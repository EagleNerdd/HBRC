import { mkdtemp, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sleep } from '@shared/utils/time';
import { FileQueue } from './queue';
import { closeQueues } from './queue.testHelper';

vi.mock('@main/logging', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

describe('FileQueue ttlSeconds', () => {
  let path: string;
  let queues: FileQueue[];
  let received: string[];

  // Opens the queue of `path`, like an app that starts. Messages can be pushed before processMessages()
  const openQueue = async () => {
    const queue = new FileQueue(path, { recoverOnStart: true });
    queues.push(queue);
    await queue.start();
    queue.stop();
    return queue;
  };

  const processMessages = async (
    queue: FileQueue,
    onMessage = async (data: string): Promise<void> => {
      received.push(data);
    }
  ) => {
    queue.onMessage(onMessage);
    await queue.start();
  };

  // Only the clock: the queue itself runs on real timers and files
  const passSeconds = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

  const waitUntilEmpty = () =>
    vi.waitFor(
      async () => {
        expect(await readdir(join(path, 'new'))).toEqual([]);
        expect(await readdir(join(path, 'cur'))).toEqual([]);
      },
      { timeout: 8000, interval: 50 }
    );

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    path = await mkdtemp(join(tmpdir(), 'hbrc-queue-'));
    queues = [];
    received = [];
  });

  afterEach(async () => {
    vi.useRealTimers();
    await closeQueues(queues);
    await rm(path, { recursive: true, force: true, maxRetries: 5 });
  });

  it('drops only the messages that waited too long', async () => {
    const queue = await openQueue();
    await queue.push('expired', { ttlSeconds: 30 });
    await queue.push('no ttl');
    await queue.push('long ttl', { ttlSeconds: 120 });
    passSeconds(31);
    await queue.push('new', { ttlSeconds: 30 });
    await processMessages(queue);
    await waitUntilEmpty();
    // Two messages of the same millisecond can swap
    expect([...received].sort()).toEqual(['long ttl', 'new', 'no ttl']);
  });

  it('counts the time the app was closed', async () => {
    const before = await openQueue();
    await before.push('expired', { ttlSeconds: 30 });
    await before.push('no ttl');
    passSeconds(3600);
    await processMessages(await openQueue());
    await waitUntilEmpty();
    expect(received).toEqual(['no ttl']);
  });

  it('stops retrying a message once it expires', async () => {
    const queue = await openQueue();
    await queue.push('message', { ttlSeconds: 30 });
    let attempts = 0;
    await processMessages(queue, async () => {
      attempts++;
      passSeconds(31);
      throw new Error('could not send');
    });
    await vi.waitFor(() => expect(attempts).toBe(1), { timeout: 8000 });
    await waitUntilEmpty();
    expect(attempts).toBe(1);
  }, 15000);

  it('ignores a ttl that is not a positive number', async () => {
    const queue = await openQueue();
    const values: any[] = [0, -1, NaN, Infinity, '30', null, undefined];
    for (const ttlSeconds of values) {
      await queue.push(String(ttlSeconds), { ttlSeconds });
    }
    passSeconds(3600);
    await processMessages(queue);
    await waitUntilEmpty();
    expect([...received].sort()).toEqual(values.map(String).sort());
  });

  it('goes on after the folder could not be read for a moment', async () => {
    const queue = await openQueue();
    const { maildir } = (queue as any).baseQueue;
    const fs = maildir.fs;
    const readdir = vi.fn((_path: string, callback: any) => setImmediate(() => callback(new Error('EPERM'))));
    maildir.fs = { ...fs, readdir };
    await queue.push('message');
    await processMessages(queue);
    await vi.waitFor(() => expect(readdir).toHaveBeenCalled());
    await sleep(100);
    expect(received).toEqual([]);
    maildir.fs = fs;
    await vi.waitFor(() => expect(received).toEqual(['message']), { timeout: 12_000 });
  }, 15000);
});
