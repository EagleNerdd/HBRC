import { createLogger, Logger } from '@main/logging';

/** How long to wait before each try. Once all of them failed, the instance stays stopped */
export const RESTART_DELAYS_SECONDS = [2, 5, 10, 20, 30, 60, 90, 120, 120, 120];
/** A browser that stays open this long is fine again: its next crash starts from the first delay */
export const STABLE_AFTER_MS = 5 * 60_000;

export type RestartState = {
  /** Number of the next try, from 1 */
  attempt: number;
  maxAttempts: number;
  /** When the next try starts (epoch ms) */
  at: number;
};

type Entry = {
  tries: number;
  waitTimer?: NodeJS.Timeout;
  stableTimer?: NodeJS.Timeout;
};

/** Opens the browser of an instance again after it crashed, waiting longer after each try */
export class InstanceRestarter {
  // An instance has an entry from its crash until it is stable, stopped or given up. cancel() removes it, so work that
  // was going on for an entry that is not here any more must not go further
  private entries = new Map<string, Entry>();
  private runningTries = new Map<string, Promise<void>>();
  private logger: Logger = createLogger('instanceRestarter');

  constructor(
    private handlers: {
      /** Clears what is left of the browser that crashed */
      cleanUp: (sessionId: string) => Promise<void>;
      open: (sessionId: string) => Promise<void>;
      /** Closes a browser that finished opening after cancel() */
      close: (sessionId: string) => Promise<void>;
      onWaiting: (sessionId: string, state: RestartState) => void;
      onGiveUp: (sessionId: string, tries: number) => void;
    }
  ) {}

  async handleCrash(sessionId: string) {
    const entry = this.entries.get(sessionId) ?? { tries: 0 };
    this.entries.set(sessionId, entry);
    this.clearTimers(entry);
    await this.handlers.cleanUp(sessionId).catch((e) => this.logger.warn('clean up failed', { sessionId, error: e }));
    if (this.entries.get(sessionId) !== entry) return;
    this.scheduleNextTry(sessionId, entry);
  }

  isWaiting(sessionId: string) {
    return !!this.entries.get(sessionId)?.waitTimer;
  }

  /** The try that is going on, if any: it can outlive cancel() */
  getRunningTry(sessionId: string) {
    return this.runningTries.get(sessionId);
  }

  /** Does the next try now. When it fails, the tries go on as planned */
  async tryNow(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry?.waitTimer) return;
    this.clearTimers(entry);
    entry.tries++;
    const running = this.runTry(sessionId, entry).finally(() => this.runningTries.delete(sessionId));
    this.runningTries.set(sessionId, running);
    return running;
  }

  cancel(sessionId: string) {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.clearTimers(entry);
    this.entries.delete(sessionId);
  }

  private async runTry(sessionId: string, entry: Entry) {
    this.logger.info('opening the browser again', { sessionId, attempt: entry.tries });
    try {
      await this.handlers.open(sessionId);
    } catch (e) {
      this.logger.error('could not open the browser again', { sessionId, attempt: entry.tries, error: e });
      if (this.entries.get(sessionId) === entry) this.scheduleNextTry(sessionId, entry);
      throw e;
    }
    if (this.entries.get(sessionId) !== entry) {
      await this.handlers.close(sessionId);
      return;
    }
    this.logger.info('the browser is open again', { sessionId, attempt: entry.tries });
    entry.stableTimer = setTimeout(() => this.cancel(sessionId), STABLE_AFTER_MS);
  }

  private scheduleNextTry(sessionId: string, entry: Entry) {
    const { tries } = entry;
    if (tries >= RESTART_DELAYS_SECONDS.length) {
      this.logger.error('giving up opening the browser again', { sessionId, tries });
      this.cancel(sessionId);
      this.handlers.onGiveUp(sessionId, tries);
      return;
    }
    const delayMs = RESTART_DELAYS_SECONDS[tries] * 1000;
    // runTry logs the error and plans the next try
    entry.waitTimer = setTimeout(() => this.tryNow(sessionId).catch(() => undefined), delayMs);
    this.handlers.onWaiting(sessionId, {
      attempt: tries + 1,
      maxAttempts: RESTART_DELAYS_SECONDS.length,
      at: Date.now() + delayMs,
    });
  }

  private clearTimers(entry: Entry) {
    clearTimeout(entry.waitTimer);
    clearTimeout(entry.stableTimer);
    entry.waitTimer = undefined;
    entry.stableTimer = undefined;
  }
}
