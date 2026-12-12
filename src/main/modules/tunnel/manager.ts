import { createLogger } from '@main/logging';
import { TunnelProvider } from './providers/base';

export type TunnelHealthCheckOptions = {
  /** Time between two checks of the public URL */
  intervalMs?: number;
  /** Time a single check may take */
  timeoutMs?: number;
  /** Consecutive failed checks after which the tunnel is restarted */
  maxFailures?: number;
  /** Upper bound of the delay before the first check of a restarted tunnel, which doubles per restart */
  maxBackoffMs?: number;
};

export type TunnelManagerOptions = {
  providers: TunnelProvider[];
  retryDelayMs?: number;
  healthCheck?: TunnelHealthCheckOptions;
  /** Replaced in tests */
  fetchFn?: typeof fetch;
};

export class TunnelManager {
  private logger = createLogger('tunnel.manager');
  private currentUrl: string | null = null;
  private urlChangedCallback: ((url: string | null) => void) | null = null;
  private stopped = false;
  private readonly retryDelayMs: number;
  private readonly healthCheckIntervalMs: number;
  private readonly healthCheckTimeoutMs: number;
  private readonly healthCheckMaxFailures: number;
  private readonly maxBackoffMs: number;
  private readonly fetchFn: typeof fetch;
  // Bumped whenever the active tunnel is replaced or stopped, so that callbacks and checks of an older
  // tunnel (e.g. the 'close' event its own stop() fires) do nothing
  private generation = 0;
  private healthCheckTimer: ReturnType<typeof setTimeout> | null = null;
  // Health-triggered restarts since a check last passed
  private restartsWithoutHealthy = 0;

  constructor(
    private readonly localPort: number,
    private readonly options: TunnelManagerOptions
  ) {
    this.retryDelayMs = options.retryDelayMs ?? 60_000;
    this.healthCheckIntervalMs = options.healthCheck?.intervalMs ?? 60_000;
    this.healthCheckTimeoutMs = options.healthCheck?.timeoutMs ?? 15_000;
    this.healthCheckMaxFailures = options.healthCheck?.maxFailures ?? 3;
    this.maxBackoffMs = options.healthCheck?.maxBackoffMs ?? 30 * 60_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  onUrlChanged(cb: (url: string | null) => void): void {
    this.urlChangedCallback = cb;
  }

  getCurrentUrl(): string | null {
    return this.currentUrl;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.logger.info('tunnel manager started', { localPort: this.localPort });
    await this.tryProviders(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.generation++;
    this.clearHealthCheck();
    await Promise.allSettled(this.options.providers.map((p) => p.stop()));
    this.currentUrl = null;
  }

  private async tryProviders(fromIndex: number): Promise<void> {
    if (this.stopped) return;

    for (let i = fromIndex; i < this.options.providers.length; i++) {
      if (this.stopped) return;
      const provider = this.options.providers[i];
      try {
        this.logger.info(`trying tunnel provider: ${provider.getName()}`);
        const url = await provider.start(this.localPort);
        if (this.stopped) {
          await provider.stop();
          return;
        }

        const generation = ++this.generation;
        this.currentUrl = url;
        this.urlChangedCallback?.(url);
        this.logger.info(`tunnel active via ${provider.getName()}`, { url });

        provider.onDisconnected(() => {
          if (this.stopped || generation !== this.generation) return;
          this.logger.warn(`${provider.getName()} disconnected, trying next provider`);
          this.dropCurrentTunnel();
          this.tryProviders(i + 1);
        });

        this.scheduleHealthCheck(generation, provider, i, url, 0, this.firstCheckDelayMs());
        return;
      } catch (err: any) {
        if (this.stopped) return;
        this.logger.warn(`${provider.getName()} failed: ${err.message}`);
      }
    }

    this.logger.error(`all tunnel providers failed, retrying in ${this.retryDelayMs}ms`);
    setTimeout(() => this.tryProviders(0), this.retryDelayMs);
  }

  /** Forgets the active tunnel: its callbacks and checks stop counting, and the server is told there is none */
  private dropCurrentTunnel(): void {
    this.generation++;
    this.clearHealthCheck();
    this.currentUrl = null;
    this.urlChangedCallback?.(null);
  }

  private clearHealthCheck(): void {
    if (this.healthCheckTimer) clearTimeout(this.healthCheckTimer);
    this.healthCheckTimer = null;
  }

  /**
   * Doubles with each restart that no passing check followed, up to maxBackoffMs, so that a tunnel that keeps
   * failing (a provider down for long, or a machine that cannot reach its own public URL) is not churned
   */
  private firstCheckDelayMs(): number {
    const factor = 2 ** Math.min(this.restartsWithoutHealthy, 10);
    return Math.min(this.healthCheckIntervalMs * factor, Math.max(this.maxBackoffMs, this.healthCheckIntervalMs));
  }

  /**
   * A provider can keep its process or socket while its public URL no longer reaches this app
   * (e.g. localtunnel answering "503 - Tunnel Unavailable"), so no 'disconnected' event comes.
   * Check the URL itself, and after several failures in a row restart with the next provider
   * (wrapping to the first), so that one provider that keeps handing out dead URLs is not retried forever
   */
  private scheduleHealthCheck(
    generation: number,
    provider: TunnelProvider,
    index: number,
    url: string,
    failures: number,
    delayMs = this.healthCheckIntervalMs
  ): void {
    this.clearHealthCheck();
    this.healthCheckTimer = setTimeout(async () => {
      if (this.stopped || generation !== this.generation) return;
      const healthy = await this.isUrlHealthy(url);
      if (this.stopped || generation !== this.generation) return;
      if (healthy) {
        this.restartsWithoutHealthy = 0;
        this.scheduleHealthCheck(generation, provider, index, url, 0);
        return;
      }
      const failed = failures + 1;
      this.logger.warn(`${provider.getName()} tunnel health check failed`, {
        failures: failed,
        maxFailures: this.healthCheckMaxFailures,
      });
      if (failed < this.healthCheckMaxFailures) {
        this.scheduleHealthCheck(generation, provider, index, url, failed);
        return;
      }
      this.restartsWithoutHealthy++;
      this.logger.warn(`${provider.getName()} tunnel unreachable, restarting tunnel`, {
        restartsWithoutHealthy: this.restartsWithoutHealthy,
      });
      this.dropCurrentTunnel();
      try {
        await provider.stop();
      } catch (err: any) {
        this.logger.warn(`${provider.getName()} stop failed: ${err.message}`);
      }
      const next = index + 1 < this.options.providers.length ? index + 1 : 0;
      await this.tryProviders(next);
    }, delayMs);
  }

  private async isUrlHealthy(url: string): Promise<boolean> {
    try {
      const resp = await this.fetchFn(`${url}/health`, {
        // localtunnel shows a reminder page instead of forwarding some requests unless this header is set
        headers: { 'bypass-tunnel-reminder': '1' },
        signal: AbortSignal.timeout(this.healthCheckTimeoutMs),
      });
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        return false;
      }
      const body = await resp.json().catch(() => null);
      return body?.status === 'ok';
    } catch {
      return false;
    }
  }
}
