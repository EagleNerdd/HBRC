import { app } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';

// During development, electron-vite starts the rebuilt app as soon as it has asked the previous one to quit, and
// the previous one holds the lock until it is gone: wait for it, as quitting here would also stop `yarn dev`
const DEV_LOCK_WAIT_MS = 30_000;
const DEV_LOCK_POLL_MS = 200;

// Chromium keeps the lock as a `SingletonLock` symlink in userData that points at `<hostname>-<pid>` of its holder
function getLockHolderPid(): number | undefined {
  try {
    const target = fs.readlinkSync(path.join(app.getPath('userData'), 'SingletonLock'));
    const separator = target.lastIndexOf('-');
    if (target.slice(0, separator) !== os.hostname()) {
      return undefined;
    }
    const pid = Number(target.slice(separator + 1));
    return Number.isInteger(pid) && pid > 0 && pid !== process.pid ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Waits before asking for the lock, as asking again after a refusal does not work: on macOS an app whose first
// request was refused never gets ready, even when a later request succeeds
function waitForPreviousDevInstance() {
  const deadline = Date.now() + DEV_LOCK_WAIT_MS;
  const waitOn = new Int32Array(new SharedArrayBuffer(4));
  // The holder is read again each time: after quick rebuilds, an instance started in between may take the lock
  // once the one this one waited for is gone
  for (let pid = getLockHolderPid(); pid && isAlive(pid) && Date.now() < deadline; pid = getLockHolderPid()) {
    // Blocks on purpose: the app must not get ready before its startup code runs, which sets command-line
    // switches that only apply until then
    Atomics.wait(waitOn, 0, 0, DEV_LOCK_POLL_MS);
  }
}

// Asks the running app to quit, which lets it save its sessions first. The installer uses it (build/installer.nsh)
const QUIT_SWITCH = '--quit';
// Tells the installer that the running app got the request: versions that do not know the switch exit with 0
const QUIT_REQUESTED_EXIT_CODE = 10;

export const isQuitRequest = (argv: string[]) => argv.includes(QUIT_SWITCH);

export function makeAppWithSingleInstanceLock(fn: () => void) {
  if (isQuitRequest(process.argv)) {
    // Asking for the lock is what sends the request to the app that holds it. Without one, there is nothing to quit
    app.exit(app.requestSingleInstanceLock() ? 0 : QUIT_REQUESTED_EXIT_CODE);
    return;
  }
  if (!app.isPackaged) {
    waitForPreviousDevInstance();
  }
  const isPrimaryInstance = app.requestSingleInstanceLock();

  !isPrimaryInstance ? app.quit() : fn();
}
