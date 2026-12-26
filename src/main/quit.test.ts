import { EventEmitter } from 'events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({ emitter: undefined as any, quit: undefined as any }));

vi.mock('electron', () => ({
  app: { on: (name: string, cb: any) => app.emitter.on(name, cb), quit: () => app.quit() },
}));
vi.mock('@main/logging', () => ({ createLogger: () => ({ error: vi.fn() }) }));

let exits: number;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  exits = 0;
  app.emitter = new EventEmitter();
  // Like Electron: quits unless a listener prevents it
  app.quit = () => {
    let isPrevented = false;
    app.emitter.emit('before-quit', { preventDefault: () => (isPrevented = true) });
    if (!isPrevented) exits++;
  };
});

afterEach(() => vi.useRealTimers());

it('quits once the preparation is done, which runs only once', async () => {
  const { isReadyToQuit, prepareBeforeQuit } = await import('./quit');
  let finish: () => void;
  const prepare = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  prepareBeforeQuit(prepare);
  app.quit();
  app.quit();
  await vi.advanceTimersByTimeAsync(1000);
  expect([exits, isReadyToQuit()]).toEqual([0, false]);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect([exits, isReadyToQuit()]).toEqual([1, true]);
  expect(prepare).toHaveBeenCalledTimes(1);
});

it('quits anyway when the preparation fails or hangs', async () => {
  for (const prepare of [() => Promise.reject(new Error('failed')), () => new Promise<void>(() => undefined)]) {
    vi.resetModules();
    app.emitter.removeAllListeners();
    exits = 0;
    const { PREPARE_TIMEOUT_MS, prepareBeforeQuit } = await import('./quit');
    prepareBeforeQuit(prepare);
    app.quit();
    await vi.advanceTimersByTimeAsync(PREPARE_TIMEOUT_MS);
    expect(exits).toBe(1);
  }
});
