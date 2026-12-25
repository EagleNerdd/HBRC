import { ChildProcess } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudflareTunnelProvider } from './cloudflare';
import { FrpTunnelProvider } from './frp';

vi.mock('@main/logging', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../downloader/components/frp', () => ({
  FrpDownloadComponent: class {
    getBinaryPath = () => 'frpc';
  },
}));

// A real process stands in for the tunnel program: Node running `script`
let script: string;
const spawned: { bin: string; args: string[]; proc: ChildProcess }[] = [];
vi.mock('child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('child_process')>();
  const spawn = (bin: string, args: string[]) => {
    const proc = original.spawn(process.execPath, ['-e', script]);
    spawned.push({ bin, args, proc });
    return proc;
  };
  return { ...original, spawn, default: { ...original, spawn } };
});

const CLOUDFLARE_URL = 'https://some-words-here.trycloudflare.com';
const keepRunning = 'setInterval(() => {}, 1000);';
const hasExited = (proc: ChildProcess) => proc.exitCode !== null || proc.signalCode !== null;

describe.each([
  {
    name: 'cloudflare',
    create: () => new CloudflareTunnelProvider('/bin/cloudflared'),
    ready: `console.error('INF |  ${CLOUDFLARE_URL}  |');`,
    url: CLOUDFLARE_URL,
  },
  {
    name: 'frp',
    create: () => new FrpTunnelProvider({ name: 'agent-1', serverAddr: 'frp.test', token: 'secret', remotePort: 6001 }),
    ready: `console.log('[I] [agent-1] start proxy success');`,
    url: 'http://frp.test:6001',
  },
])('$name tunnel provider', ({ create, ready, url }) => {
  let provider: ReturnType<typeof create>;
  const onDisconnected = vi.fn();

  beforeEach(() => {
    spawned.length = 0;
    onDisconnected.mockReset();
    provider = create();
    provider.onDisconnected(onDisconnected);
  });

  afterEach(async () => {
    await provider.stop();
    spawned.forEach(({ proc }) => proc.kill());
  });

  it('gives the URL once the program reports it', async () => {
    script = ready + keepRunning;
    expect(await provider.start(5000)).toBe(url);
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it('fails when the program exits before that', async () => {
    script = 'process.exit(3)';
    await expect(provider.start(5000)).rejects.toThrow('exited with code 3');
  });

  it('reports a program that exits later', async () => {
    script = `${ready} setTimeout(() => process.exit(1), 200);`;
    await provider.start(5000);
    await vi.waitFor(() => expect(onDisconnected).toHaveBeenCalledTimes(1), { timeout: 5000 });
  });

  it('ends the program when stopped, without reporting a disconnection', async () => {
    script = ready + keepRunning;
    await provider.start(5000);
    await provider.stop();
    await vi.waitFor(() => expect(hasExited(spawned[0].proc)).toBe(true), { timeout: 5000 });
    expect(onDisconnected).not.toHaveBeenCalled();
  });
});

describe('command of the tunnel programs', () => {
  it('points cloudflared at the local server over IPv4', async () => {
    script = `console.error('${CLOUDFLARE_URL}');${keepRunning}`;
    const provider = new CloudflareTunnelProvider('/bin/cloudflared');
    await provider.start(5000);
    const { bin, args } = spawned[spawned.length - 1];
    expect([bin, ...args]).toEqual(['/bin/cloudflared', 'tunnel', '--url', 'http://127.0.0.1:5000']);
    await provider.stop();
  });

  it('writes the frpc config, and removes it with its token when stopped', async () => {
    script = `console.log('start proxy success');${keepRunning}`;
    const provider = new FrpTunnelProvider({
      name: 'agent-1',
      serverAddr: 'frp.test',
      token: 'secret',
      remotePort: 6001,
    });
    await provider.start(5000);
    const configPath = spawned[spawned.length - 1].args[1];
    const config = readFileSync(configPath, 'utf-8').split('\n');
    expect(config).toEqual(
      expect.arrayContaining([
        'serverAddr = "frp.test"',
        'serverPort = 7000',
        'auth.token = "secret"',
        'name = "agent-1"',
        'localIP = "127.0.0.1"',
        'localPort = 5000',
        'remotePort = 6001',
      ])
    );
    await provider.stop();
    expect(existsSync(configPath)).toBe(false);
  });
});
