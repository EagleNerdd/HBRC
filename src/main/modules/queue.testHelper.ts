import { sleep } from '@shared/utils/time';
import { Queue } from '@shared/queue/base';

/**
 * For tests that delete the folder of a queue. stop() keeps watching the folder, for later starts: deleting it then
 * makes file-queue throw outside of the test, and Windows may refuse to delete a watched folder
 */
export const closeQueues = async (queues: Queue[]) => {
  for (const queue of queues as any[]) {
    queue.stop();
    queue.baseQueue?.stop();
    queue.baseQueue?.maildir.removeAllListeners('new');
  }
  // Lets a read of the folder that already began end
  await sleep(100);
};
