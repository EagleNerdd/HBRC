import { open, rename, rm } from 'fs/promises';
import { setTimeout as sleep } from 'timers/promises';

const RENAME_MAX_TRIES = 10;
const RENAME_RETRY_DELAY_MS = 50;

const lastWrites = new Map<string, Promise<void>>();

/**
 * Writes a file so that it always holds either its old or its new content, also when the app is killed or the computer
 * loses power meanwhile. Writes to the same path are done one after another, so the last call wins
 */
export const writeFileAtomic = async (path: string, data: string): Promise<void> => {
  const previous = lastWrites.get(path) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(() => replaceFile(path, data));
  lastWrites.set(path, current);
  try {
    await current;
  } finally {
    if (lastWrites.get(path) === current) lastWrites.delete(path);
  }
};

const replaceFile = async (path: string, data: string) => {
  // In the same folder, since a file cannot be renamed to another disk. Always the same name, so that a file left by a
  // killed app is overwritten by the next write
  const tempPath = `${path}.tmp`;
  try {
    const file = await open(tempPath, 'w');
    try {
      await file.writeFile(data);
      // Otherwise the new name can reach the disk before the content does
      await file.sync();
    } finally {
      await file.close();
    }
    await renameWithRetry(tempPath, path);
  } catch (e) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw e;
  }
};

/** Windows refuses to replace a file while another program, such as an antivirus, has it open */
const renameWithRetry = async (from: string, to: string) => {
  for (let tries = 1; ; tries++) {
    try {
      return await rename(from, to);
    } catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || tries >= RENAME_MAX_TRIES) throw e;
      await sleep(RENAME_RETRY_DELAY_MS);
    }
  }
};
