import { IncomingTransportMessage, OutgoingTransportMessage } from '@shared/types/message';
import { BaseTransporterManager, SendMessageOptions, TransporterMessaging } from './base';
import { Queue, QueuePushOptions } from '@shared/queue/base';
import { FileQueue } from '@main/modules/queue';
import { ClientEvents } from '@main/modules/events';
import { getDataPath } from '@main/utils';

const DEFAULT_TRANSPORTER = 'default';

type CttQueueItem = { message: OutgoingTransportMessage; transporter?: string };

// The app sends its current state again each time the default transporter connects, so these are never retried: an
// old one that arrives after a newer one would overwrite it (for example with the URL of a closed tunnel)
const isStateSnapshot = (message: OutgoingTransportMessage) =>
  !!message.agent || message.instanceManager?.action === 'listInstance';

export class DefaultTransporterManager extends BaseTransporterManager implements TransporterMessaging {
  private ttcMessagesQueue: Queue; // TransporterToController: this queue pass message from transporter to controller
  // ControllerToTransporter: one queue per transporter, so that a slow transporter (for example an HTTP endpoint
  // with a backlog) does not hold back the messages of another one
  private cttMessagesQueues = new Map<string, FileQueue>();
  // The single ControllerToTransporter queue of v0.0.3-alpha.7 and earlier. Messages left in it are moved to the
  // queue of their transporter; nothing is added to it anymore.
  // TODO: remove it once no install can still upgrade directly from v0.0.3-alpha.7 or earlier (at v0.1.0 at the
  // earliest). An install that upgrades after that loses the messages it had not sent yet
  private legacyCttMessagesQueue: FileQueue;

  constructor(clientEvents: ClientEvents) {
    super(clientEvents);
    this.ttcMessagesQueue = new FileQueue(getDataPath('message_queues', 'ttc'), {
      name: 'ttc',
      messageMaxRequeueNumber: 20,
    });
    this.legacyCttMessagesQueue = new FileQueue(getDataPath('message_queues', 'ctt'), {
      name: 'ctt',
      recoverOnStart: true,
    });
  }

  async sendMessage(message: OutgoingTransportMessage, options?: SendMessageOptions): Promise<void> {
    const retry = options?.retry !== false && !isStateSnapshot(message);
    await this.pushToTransporterQueue(options?.transporter ?? DEFAULT_TRANSPORTER, message, {
      retry,
      ttlSeconds: options?.ttlSeconds,
    });
  }

  onMessageReceived(cb: (message: IncomingTransportMessage) => Promise<void>): void {
    this.ttcMessagesQueue.onMessage(cb);
  }

  private async pushToTransporterQueue(name: string, message: OutgoingTransportMessage, options?: QueuePushOptions) {
    const queue = this.cttMessagesQueues.get(name);
    if (!queue) {
      throw new Error(`Not found transporter: ${name}`);
    }
    await queue.push({ message, transporter: name } as CttQueueItem, options);
  }

  private async startTransporterQueue(name: string) {
    const existing = this.cttMessagesQueues.get(name);
    if (existing) {
      // Stopped by close(), when the user disconnected from the server
      await existing.start();
      return;
    }
    // The transporter name comes from the connection string, so it is encoded to stay one path segment
    const queueName = `ctt-${encodeURIComponent(name)}`;
    const queue = new FileQueue(getDataPath('message_queues', queueName), { name: queueName, recoverOnStart: true });
    queue.onMessage(async (data: CttQueueItem) => {
      // Looked up on every message: setting new options replaces the transporter under the same name
      const transporter = this.getTransporter(name);
      if (!transporter) {
        throw new Error(`Not found transporter: ${name}`);
      }
      await transporter.send(data.message);
    });
    this.cttMessagesQueues.set(name, queue);
    await queue.start();
  }

  async init() {
    const defaultTransporter = this.defaultTransporter;
    if (!defaultTransporter) {
      throw new Error('Default transporter not found');
    }
    this.clientEvents.onTransporterStatusChanged.emit('connecting');

    // Start queues before connecting transporters to avoid push() before start()
    for (const name of Object.keys(this.transporters)) {
      await this.startTransporterQueue(name);
    }
    this.legacyCttMessagesQueue.onMessage(async (data: CttQueueItem) => {
      // Left by an earlier run, so older than the state sent when the transporter connects
      if (isStateSnapshot(data.message)) return;
      await this.pushToTransporterQueue(data.transporter ?? DEFAULT_TRANSPORTER, data.message);
    });
    this.ttcMessagesQueue.start();
    this.legacyCttMessagesQueue.start();

    // Register transporter callbacks and connect after queues are ready
    defaultTransporter.onConnected(async () => {
      this.clientEvents.onTransporterStatusChanged.emit('connected');
    });
    defaultTransporter.onReceive(async (message: IncomingTransportMessage) => {
      if (message.controlInstance || message.manageInstance) {
        await this.ttcMessagesQueue.push(message);
      } else {
        this.logger.warn('Unknown message type', { message });
      }
    });

    defaultTransporter.connect();
    for (const [k, v] of Object.entries(this.transporters)) {
      if (k != DEFAULT_TRANSPORTER) {
        v.connect();
      }
    }
  }

  close(): void {
    (this.ttcMessagesQueue as FileQueue).stop();
    this.legacyCttMessagesQueue.stop();
    this.cttMessagesQueues.forEach((queue) => queue.stop());
    super.close();
  }
}
