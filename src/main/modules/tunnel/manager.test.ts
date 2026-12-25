import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TunnelManager } from './manager';
import { TunnelProvider } from './providers/base';

vi.mock('@main/logging', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const RETRY_MS = 60_000;
const CHECK_MS = 10_000;

class FakeProvider implements TunnelProvider {
  starts = 0;
  disconnect: () => void = () => undefined;
  stop = vi.fn(async () => undefined);

  constructor(
    private readonly name: string,
    public works = true
  ) {}

  getName() {
    return this.name;
  }

  async start(localPort: number) {
    this.starts++;
    if (!this.works) throw new Error('unavailable');
    return `https://${this.name}-${this.starts}.test:${localPort}`;
  }

  onDisconnected(cb: () => void) {
    this.disconnect = cb;
  }
}

describe('TunnelManager', () => {
  let a: FakeProvider;
  let b: FakeProvider;
  let manager: TunnelManager;
  let urls: (string | null)[];
  let fetchFn: ReturnType<typeof vi.fn>;

  const healthy = async () => new Response('{"status":"ok"}');
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    a = new FakeProvider('a');
    b = new FakeProvider('b');
    urls = [];
    fetchFn = vi.fn(healthy);
    manager = new TunnelManager(5000, {
      providers: [a, b],
      retryDelayMs: RETRY_MS,
      healthCheck: { intervalMs: CHECK_MS, maxFailures: 3 },
      fetchFn: fetchFn as any,
    });
    manager.onUrlChanged((url) => urls.push(url));
  });

  afterEach(async () => {
    await manager.stop();
    vi.useRealTimers();
  });

  it('uses the first provider that works', async () => {
    a.works = false;
    await manager.start();
    expect(urls).toEqual(['https://b-1.test:5000']);
    expect(manager.getCurrentUrl()).toBe('https://b-1.test:5000');
  });

  it('tries all providers again later when none works', async () => {
    a.works = b.works = false;
    await manager.start();
    expect(manager.getCurrentUrl()).toBeNull();
    a.works = true;
    await pass(RETRY_MS - 1);
    expect(a.starts).toBe(1);
    await pass(1);
    expect(urls).toEqual(['https://a-2.test:5000']);
  });

  it('moves to the next provider when the tunnel disconnects', async () => {
    await manager.start();
    a.disconnect();
    await pass(0);
    expect(urls).toEqual(['https://a-1.test:5000', null, 'https://b-1.test:5000']);
  });

  it('ignores the disconnection of a tunnel it already replaced', async () => {
    await manager.start();
    const disconnectOld = a.disconnect;
    disconnectOld();
    await pass(0);
    disconnectOld();
    await pass(0);
    expect(manager.getCurrentUrl()).toBe('https://b-1.test:5000');
    expect(b.starts).toBe(1);
  });

  it('starts nothing anymore once stopped', async () => {
    await manager.start();
    await manager.stop();
    a.disconnect();
    await pass(RETRY_MS * 10);
    expect(manager.getCurrentUrl()).toBeNull();
    expect([a.starts, b.starts]).toEqual([1, 0]);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(a.stop).toHaveBeenCalled();
  });

  it('does not retry the providers once stopped', async () => {
    a.works = b.works = false;
    await manager.start();
    await manager.stop();
    await pass(RETRY_MS * 2);
    expect([a.starts, b.starts]).toEqual([1, 1]);
  });

  describe('health check', () => {
    it('keeps a tunnel whose URL reaches the app', async () => {
      await manager.start();
      await pass(CHECK_MS * 5);
      expect(fetchFn).toHaveBeenCalledTimes(5);
      expect(fetchFn.mock.calls[0][0]).toBe('https://a-1.test:5000/health');
      expect(urls).toHaveLength(1);
    });

    it.each<[string, () => Promise<Response>]>([
      ['an error status', async () => new Response('Tunnel Unavailable', { status: 503 })],
      ['a page of the tunnel service', async () => new Response('<html>reminder</html>')],
      ['no answer', async () => Promise.reject(new Error('unreachable'))],
    ])('restarts with the next provider after 3 checks in a row got %s', async (_name, answer) => {
      await manager.start();
      fetchFn.mockImplementation(answer);
      await pass(CHECK_MS * 2);
      expect(urls).toHaveLength(1);
      await pass(CHECK_MS);
      expect(a.stop).toHaveBeenCalled();
      expect(urls).toEqual(['https://a-1.test:5000', null, 'https://b-1.test:5000']);
    });

    it('counts only the failures in a row', async () => {
      await manager.start();
      const fail = async () => new Response('', { status: 503 });
      fetchFn
        .mockImplementationOnce(fail)
        .mockImplementationOnce(fail)
        .mockImplementationOnce(healthy)
        .mockImplementationOnce(fail)
        .mockImplementationOnce(fail);
      await pass(CHECK_MS * 6);
      expect(fetchFn).toHaveBeenCalledTimes(6);
      expect(urls).toHaveLength(1);
    });

    it('waits longer before it checks a restarted tunnel, and goes back to the first provider', async () => {
      fetchFn.mockImplementation(async () => new Response('', { status: 503 }));
      await manager.start();
      await pass(CHECK_MS * 3);
      expect(b.starts).toBe(1);
      await pass(CHECK_MS * 2 - 1);
      expect(fetchFn).toHaveBeenCalledTimes(3);
      await pass(1 + CHECK_MS * 2);
      expect(fetchFn).toHaveBeenCalledTimes(6);
      expect(a.starts).toBe(2);
    });
  });
});
