import { spawn, ChildProcess } from 'child_process';
import { BaseTunnelProvider } from './base';

const TUNNEL_URL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const START_TIMEOUT_MS = 30_000;

export class CloudflareTunnelProvider extends BaseTunnelProvider {
  private process: ChildProcess | null = null;

  constructor(private readonly cloudflaredBinPath: string) {
    super('cloudflare');
  }

  async start(localPort: number): Promise<string> {
    const bin = this.cloudflaredBinPath;

    return new Promise((resolve, reject) => {
      // 127.0.0.1, not localhost: the local server listens on IPv4 only, and localhost may resolve to ::1
      const proc = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${localPort}`]);
      this.process = proc;

      const timeout = setTimeout(() => {
        proc.kill();
        reject(new Error('cloudflare tunnel timed out waiting for URL'));
      }, START_TIMEOUT_MS);

      // cloudflared prints the tunnel URL to stderr
      proc.stderr?.on('data', (data: Buffer) => {
        const text = data.toString();
        this.logger.debug('cloudflared stderr', { text });
        const match = text.match(TUNNEL_URL_PATTERN);
        if (match) {
          clearTimeout(timeout);
          resolve(match[0]);
        }
      });

      proc.on('exit', (code) => {
        clearTimeout(timeout);
        // No-op once the URL resolved; before that, also ends a start that stop() interrupted (code null)
        reject(new Error(`cloudflared exited with code ${code}`));
        // A process this provider already stopped or replaced must not report the current tunnel as gone
        if (proc !== this.process) return;
        this.disconnectedCallback?.();
      });
    });
  }

  async stop(): Promise<void> {
    this.process?.kill();
    this.process = null;
  }
}
