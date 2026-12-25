import { IncomingTransportMessage, OutgoingTransportMessage } from '@shared/types/message';
import { BaseTransporterManager, TransporterMessaging } from './base';
import { Queue } from '@shared/queue/base';
import { FileQueue } from '@main/modules/queue';
import { ClientEvents } from '@main/modules/events';
import { getDataPath } from '@main/utils';

const DEFAULT_TRANSPORTER = 'default';

type CttQueueItem = { message: OutgoingTransportMessage; transporter?: string };

export class DefaultTransporterManager extends BaseTransporterManager implements TransporterMessaging {
  private ttcMessagesQueue: Queue; // TransporterToController: this queue pass message from transporter to controller
  // ControllerToTransporter: one queue per transporter, so that a slow transporter (for example an HTTP endpoint
  // with a backlog) does not hold back the messages of another one
  private cttMessagesQueues = new Map<string, FileQueue>();
  // The single ControllerToTransporter queue of earlier versions. Messages left in it are moved to the queue of
  // their transporter
  private legacyCttMessagesQueue: FileQueue;

  constructor(clientEvents: ClientEvents) {
    super(clientEvents);
    this.ttcMessagesQueue = new FileQueue(getDataPath('message_queues', 'ttc'), {
      name: 'ttc',
      messageMaxRequeueNumber: 20,
    });
    this.legacyCttMessagesQueue = new FileQueue(getDataPath('message_queues', 'ctt'), {
      name: 'ctt',
    });
  }

  async sendMessage(message: OutgoingTransportMessage, options?: { transporter?: string }): Promise<void> {
    await this.pushToTransporterQueue(options?.transporter ?? DEFAULT_TRANSPORTER, message);
  }

  onMessageReceived(cb: (message: IncomingTransportMessage) => Promise<void>): void {
    this.ttcMessagesQueue.onMessage(cb);
  }

  private async pushToTransporterQueue(name: string, message: OutgoingTransportMessage) {
    const queue = this.cttMessagesQueues.get(name);
    if (!queue) {
      throw new Error(`Not found transporter: ${name}`);
    }
    await queue.push({ message, transporter: name } as CttQueueItem);
  }

  private async startTransporterQueue(name: string) {
    if (this.cttMessagesQueues.has(name)) {
      return;
    }
    // The transporter name comes from the connection string, so it is encoded to stay one path segment
    const queueName = `ctt-${encodeURIComponent(name)}`;
    const queue = new FileQueue(getDataPath('message_queues', queueName), { name: queueName });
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
