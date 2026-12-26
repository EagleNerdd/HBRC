import { app } from 'electron';
import { createLogger } from '@main/logging';

// Something that hangs (a page that never loads, for one) must not keep the app open for good
export const PREPARE_TIMEOUT_MS = 15_000;

let isPrepared = false;

/** The app is done preparing, so its windows can close */
export const isReadyToQuit = () => isPrepared;

/** Holds back a quit, whichever way the app was asked to, until `prepare` is done */
export const prepareBeforeQuit = (prepare: () => Promise<void>) => {
  const logger = createLogger('quit');
  let isPreparing = false;
  app.on('before-quit', async (event) => {
    if (isPrepared) return;
    event.preventDefault();
    if (isPreparing) return;
    isPreparing = true;
    let timer: NodeJS.Timeout;
    try {
      await Promise.race([
        prepare(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Timed out')), PREPARE_TIMEOUT_MS);
        }),
      ]);
    } catch (e) {
      logger.error('could not finish preparing to quit, quitting anyway', { error: e?.message ?? e });
    }
    clearTimeout(timer);
    isPrepared = true;
    app.quit();
  });
};
