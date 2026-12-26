import { mkdirSync } from 'fs';
import { readdir, rename } from 'fs/promises';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { Queue as BaseFileQueue } from 'file-queue';
import { OnMessageCallback, Queue, QueuePushOptions } from '@shared/queue';
import { sleep } from '@shared/utils/time';
import { createLogger, Logger } from '@main/logging';

const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
const MISSED_MESSAGES_CHECK_INTERVAL_MS = 5_000;

// Kept with the message, so that the time the app is closed counts too
const getExpiration = (ttlSeconds: unknown) =>
  typeof ttlSeconds === 'number' && ttlSeconds > 0 && Number.isFinite(ttlSeconds)
    ? { expiresAt: Date.now() + ttlSeconds * 1000 }
    : {};

export class FileQueue implements Queue {
  private baseQueue?: BaseFileQueue;
  private opening?: Promise<void>;
  private messageCallback?: OnMessageCallback;
  private messageMaxRequeueNumber = -1;
  private messageRequeueMap = new Map<string, any>();
  private running = false;
  // The processing loop can outlive stop(): it only ends once the message or the wait it is on is over
  private isLoopActive = false;
  private missedMessagesTimer?: NodeJS.Timeout;
  private maxRetryDelayMs = DEFAULT_MAX_RETRY_DELAY_MS;
  private recoverOnStart = false;
  private logger: Logger;

  constructor(
    private path: string,
    options: {
      messageMaxRequeueNumber?: number;
      maxRetryDelayMs?: number;
      name?: string;
      /**
       * Put back the messages that were being processed, or waiting for a retry, when the app last closed. Such a
       * message may already have been processed, so only for messages that are safe to process twice
       */
      recoverOnStart?: boolean;
    } = {}
  ) {
    if (options.messageMaxRequeueNumber !== undefined) {
      this.messageMaxRequeueNumber = options.messageMaxRequeueNumber;
    }
    if (options.maxRetryDelayMs !== undefined) {
      this.maxRetryDelayMs = options.maxRetryDelayMs;
    }
    this.recoverOnStart = options.recoverOnStart ?? false;
    this.logger = createLogger(`queue.${options.name ?? path}`);
    mkdirSync(path, { recursive: true });
  }

  onMessage(cb: OnMessageCallback) {
    this.messageCallback = (msgStore: any) => {
      return cb(msgStore.data);
    };
  }

  async clear(): Promise<void> {
    if (!this.baseQueue) {
      throw new Error('Queue not started');
    }
    this.baseQueue.clear();
  }

  /** Stops processing messages. They can still be pushed, and are processed after the next start() */
  stop(): void {
    this.running = false;
    clearInterval(this.missedMessagesTimer);
    this.missedMessagesTimer = undefined;
  }

  // file-queue keeps a message in `cur` from the moment it is taken until it is committed, and only reads `new`
  private async recoverUnfinishedMessages() {
    const curPath = join(this.path, 'cur');
    let names: string[];
    try {
      names = await readdir(curPath);
    } catch (e) {
      if (e.code !== 'ENOENT') {
        this.logger.error('could not read unfinished messages', { error: e?.message ?? e });
      }
      return;
    }
    if (!names.length) return;
    let recovered = 0;
    for (const name of names) {
      try {
        await rename(join(curPath, name), join(this.path, 'new', name));
        recovered++;
      } catch (e) {
        this.logger.error('could not recover message', { name, error: e?.message ?? e });
      }
    }
    this.logger.info('recovered unfinished messages', { recovered, total: names.length });
  }

  async start(): Promise<void> {
    this.running = true;
    this.opening ??= this.open();
    await this.opening;
    if (!this.running) return;
    if (!this.missedMessagesTimer) {
      this.missedMessagesTimer = setInterval(() => this.checkMissedMessages(), MISSED_MESSAGES_CHECK_INTERVAL_MS);
    }
    // A loop left from before stop() goes on by itself: a second one would process messages out of order
    if (this.isLoopActive) return;
    this.isLoopActive = true;
    this.processMessages().catch((e) => {
      this.isLoopActive = false;
      this.logger.error('processing loop failed', { error: e });
    });
  }

  private async open() {
    this.baseQueue = await new Promise((resolve) => {
      const q = new BaseFileQueue(this.path, () => {
        resolve(q);
      });
    });
    this.handleFolderReadErrors();
    if (this.recoverOnStart) {
      await this.recoverUnfinishedMessages();
    }
  }

  /**
   * file-queue ignores a failed read of `new` (an antivirus can hold the folder for a moment) and then throws where
   * nothing can catch it, which also ends the processing loop. Report no messages instead: the loop waits, and
   * checkMissedMessages() wakes it up once the folder can be read again
   */
  private handleFolderReadErrors() {
    const maildir = this.baseQueue.maildir;
    const listNew = maildir.listNew.bind(maildir);
    maildir.listNew = (callback: (err: any, names: string[]) => void) =>
      listNew((err: any, names: string[]) => {
        if (err) this.logger.error('could not read messages, trying again later', { error: err.message });
        callback(null, err ? [] : names);
      });
  }

  /**
   * file-queue waits for a file system event once `new` is empty, and never looks again by itself. Such an event can be
   * missed, which would leave a message waiting until the next one comes, so look for messages from time to time too
   */
  private async checkMissedMessages() {
    try {
      const names = await readdir(join(this.path, 'new'));
      if (names.length && this.running) {
        // Same as the file system event: wakes the loop up if it waits, and does nothing otherwise
        this.baseQueue.maildir.emit('new', names);
      }
    } catch (e) {
      this.logger.error('could not check for missed messages', { error: e?.message ?? e });
    }
  }

  private async processMessages() {
    while (this.running) {
      let tpopResult: { data?: any; commit: any; rollback: any };
      try {
        tpopResult = await this.tpop();
      } catch (e) {
        this.logger.error('tpop error', { error: e });
        await sleep(1000);
        continue;
      }

      const { data, commit, rollback } = tpopResult;
      if (!this.running) {
        // Stopped while waiting: leave the message for the next start()
        await rollback().catch((e: any) => this.logger.error('rollback error', { error: e }));
        continue;
      }
      if (!data) {
        await sleep(500);
        continue;
      }

      const { msgId } = data;
      try {
        if (data.expiresAt && Date.now() > data.expiresAt) {
          this.logger.info('message dropped, it expired', { msgId, expiresAt: data.expiresAt });
          await commit();
          this.messageRequeueMap.delete(msgId);
          continue;
        }
        if (this.messageCallback) {
          await this.messageCallback(data);
        }
        await commit();
        this.messageRequeueMap.delete(msgId);
      } catch (e) {
        if (data.retry === false) {
          this.logger.warn('message dropped, it is not retried', { error: e?.message ?? e, data });
          await commit();
          continue;
        }
        const retryData = this.messageRequeueMap.get(msgId) ?? { retryCount: 0 };
        retryData.error = e;
        const shouldRequeue = this.messageMaxRequeueNumber < 0 || retryData.retryCount < this.messageMaxRequeueNumber;
        if (shouldRequeue) {
          retryData.retryCount++;
          this.messageRequeueMap.set(msgId, retryData);
          const delayTime = Math.min(Math.pow(2, retryData.retryCount) * 1000, this.maxRetryDelayMs);
          this.logger.warn('retrying message', { retryCount: retryData.retryCount, error: e?.message ?? e, data });
          setTimeout(async () => {
            try {
              await rollback();
            } catch (rollbackErr) {
              this.logger.error('rollback error', { error: rollbackErr });
            }
          }, delayTime);
        } else {
          this.logger.error('message dropped after max retries', {
            retryCount: retryData.retryCount,
            error: e?.message ?? e,
            data,
          });
          await commit();
          this.messageRequeueMap.delete(msgId);
        }
      }
    }
    // Right after the check of `running`, so that a start() from here on begins a new loop
    this.isLoopActive = false;
  }

  async tpop(): Promise<{ err?: any; data?: any; commit: any; rollback: any }> {
    return new Promise((resolve, reject) => {
      if (!this.baseQueue) {
        reject(new Error('Queue not started'));
      }
      this.baseQueue.tpop((err: any, data: any, commit: any, rollback: any) => {
        const commitFn = async () => {
          await new Promise((commitResolve, commitReject) => {
            commit((err: any) => {
              if (!err) {
                commitResolve(null);
              } else {
                commitReject(err);
              }
            });
          });
        };
        const rollbackFn = async () => {
          await new Promise((rollbackResolve, rollbackReject) => {
            rollback((err: any) => {
              if (!err) {
                rollbackResolve(null);
              } else {
                rollbackReject(err);
              }
            });
          });
        };
        if (err) {
          reject({
            err,
            commit: commitFn,
            rollback: rollbackFn,
          });
        } else {
          resolve({ data, commit: commitFn, rollback: rollbackFn });
        }
      });
    });
  }

  async pop(): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.baseQueue) {
        reject(new Error('Queue not started'));
      }
      this.baseQueue.pop((err: any, data: any) => {
        if (err) {
          reject(err);
        } else {
          resolve(data);
        }
      });
    });
  }

  async push(data: any, options?: QueuePushOptions) {
    if (!this.baseQueue) {
      throw new Error('Queue not started');
    }
    const storeData = {
      msgId: randomUUID().toString(),
      data,
      ...(options?.retry === false ? { retry: false } : {}),
      ...getExpiration(options?.ttlSeconds),
    };
    await new Promise((resolve, reject) => {
      this.baseQueue.push(storeData, (err: any) => {
        if (err) {
          reject(err);
        } else {
          resolve(data);
        }
      });
    });
  }
}
