import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InstanceRestarter, RESTART_DELAYS_SECONDS, STABLE_AFTER_MS } from './restarter';

vi.mock('@main/logging', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const ID = 'session-1';

describe('InstanceRestarter', () => {
  const handlers = {
    cleanUp: vi.fn(async () => {}),
    open: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onWaiting: vi.fn(),
    onGiveUp: vi.fn(),
  };
  let restarter: InstanceRestarter;
  const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
  const nextAttempt = () => handlers.onWaiting.mock.lastCall?.[1].attempt;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    handlers.cleanUp.mockResolvedValue();
    handlers.open.mockResolvedValue();
    restarter = new InstanceRestarter(handlers);
  });
  afterEach(() => vi.useRealTimers());

  it('clears the crashed browser, then opens it again after the first delay', async () => {
    handlers.cleanUp.mockRejectedValue(new Error('already gone'));
    await restarter.handleCrash(ID);
    expect(handlers.cleanUp).toHaveBeenCalledTimes(1);
    expect(handlers.onWaiting).toHaveBeenCalledWith(ID, { attempt: 1, maxAttempts: 10, at: Date.now() + 2000 });
    await wait(1.9);
    expect(handlers.open).not.toHaveBeenCalled();
    await wait(0.1);
    expect(handlers.open).toHaveBeenCalledTimes(1);
    expect(restarter.isWaiting(ID)).toBe(false);
  });

  it('waits longer after each failure, and gives up after 10 tries', async () => {
    expect(RESTART_DELAYS_SECONDS).toEqual([2, 5, 10, 20, 30, 60, 90, 120, 120, 120]);
    handlers.open.mockRejectedValue(new Error('no browser'));
    await restarter.handleCrash(ID);
    for (let i = 0; i < 10; i++) {
      expect(nextAttempt()).toBe(i + 1);
      await wait(RESTART_DELAYS_SECONDS[i] - 0.1);
      expect(handlers.open).toHaveBeenCalledTimes(i);
      expect(handlers.onGiveUp).not.toHaveBeenCalled();
      await wait(0.1);
      expect(handlers.open).toHaveBeenCalledTimes(i + 1);
    }
    expect(handlers.onGiveUp).toHaveBeenCalledExactlyOnceWith(ID, 10);
    await wait(3600);
    expect(handlers.open).toHaveBeenCalledTimes(10);
  });

  it('goes on counting when the browser crashes again soon, and starts over once it was stable', async () => {
    await restarter.handleCrash(ID);
    await wait(2);
    await wait(STABLE_AFTER_MS / 1000 - 1);
    await restarter.handleCrash(ID);
    expect(nextAttempt()).toBe(2);
    await wait(5);
    await wait(STABLE_AFTER_MS / 1000);
    await restarter.handleCrash(ID);
    expect(nextAttempt()).toBe(1);
  });

  it('does the next try now when asked, and keeps the plan when it fails', async () => {
    handlers.open.mockRejectedValueOnce(new Error('no browser'));
    await restarter.handleCrash(ID);
    await expect(restarter.tryNow(ID)).rejects.toThrow('no browser');
    expect(nextAttempt()).toBe(2);
    await wait(4.9);
    expect(handlers.open).toHaveBeenCalledTimes(1);
    await wait(0.1);
    expect(handlers.open).toHaveBeenCalledTimes(2);
  });

  it('does nothing more once cancelled, while waiting or while clearing the crashed browser', async () => {
    await restarter.handleCrash(ID);
    restarter.cancel(ID);
    expect(restarter.isWaiting(ID)).toBe(false);

    let endCleanUp: () => void;
    handlers.cleanUp.mockReturnValueOnce(new Promise((resolve) => (endCleanUp = resolve)));
    const crash = restarter.handleCrash(ID);
    restarter.cancel(ID);
    endCleanUp();
    await crash;
    await wait(3600);
    expect(handlers.open).not.toHaveBeenCalled();
    expect(handlers.onWaiting).toHaveBeenCalledTimes(1);
  });

  it('closes the browser that finishes opening after it was cancelled', async () => {
    let endOpen: () => void;
    handlers.open.mockReturnValueOnce(new Promise((resolve) => (endOpen = resolve)));
    await restarter.handleCrash(ID);
    await wait(2);
    restarter.cancel(ID);
    const running = restarter.getRunningTry(ID);
    expect(handlers.close).not.toHaveBeenCalled();
    endOpen();
    await running;
    expect(handlers.close).toHaveBeenCalledExactlyOnceWith(ID);
    expect(restarter.getRunningTry(ID)).toBeUndefined();
  });

  it('keeps the tries of each instance apart', async () => {
    handlers.open.mockRejectedValueOnce(new Error('no browser'));
    await restarter.handleCrash(ID);
    await wait(2);
    await restarter.handleCrash('session-2');
    expect(handlers.onWaiting.mock.lastCall).toMatchObject(['session-2', { attempt: 1 }]);
    restarter.cancel(ID);
    expect(restarter.isWaiting('session-2')).toBe(true);
  });
});
