import { app } from 'electron';
import { makeAppWithSingleInstanceLock } from './factories';
import { Application } from './app';
import { initMenu } from './menu';
import { createLogger } from './logging';
import { isAppQuitting, setAppQuitting } from './utils';
import { prepareBeforeQuit } from './quit';

const logger = createLogger('entry');

app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
  // On certificate error we disable default behaviour (stop loading the page)
  // and we then say "it is all fine - true" to the callback
  event.preventDefault();
  callback(true);
});
app.commandLine.appendSwitch('ignore-certificate-errors');

// Once the app starts quitting (app.quit(), the Quit menu, a relaunch, SIGTERM), a window that hides instead of
// closing must let the close through, or it cancels the quit and the process stays alive
app.on('before-quit', () => {
  setAppQuitting(true);
});

// A page's beforeunload handler (web apps use them to warn before leaving) cancels the close of its window, and with
// it the quit, unless the unload is let through
app.on('web-contents-created', (_, contents) => {
  contents.on('will-prevent-unload', (event) => {
    if (isAppQuitting()) {
      event.preventDefault();
    }
  });
});

makeAppWithSingleInstanceLock(async () => {
  try {
    const hicApp = new Application(app, {});
    prepareBeforeQuit(() => hicApp.prepareToQuit());
    initMenu(app);
    await hicApp.init();
  } catch (e) {
    logger.error('Init application got error', { error: e.message });
    app.quit();
  }
});
