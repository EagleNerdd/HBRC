import { IncomingTransportMessage, OutgoingTransportMessage } from '@shared/types/message';
import { BaseTransporterManager, TransporterMessaging } from './base';
import { Queue } from '@shared/queue/base';
import { FileQueue } from '@main/modules/queue';
import { ClientEvents } from '@main/modules/events';
import { getDataPath } from '@main/utils';
import { Transporter } from '../backend';

const DEFAULT_TRANSPORTER = 'default';
const HEARTBEAT_TIMEOUT_MS = 10_000;

type QueuedMessage = { message: OutgoingTransportMessage; transporter?: string };

const isHeartbeat = (message: OutgoingTransportMessage) =>
  message.browserInstance?.action === 'postMessage' && message.browserInstance.payload?.action === 'ping';

// Snapshots of the agent's state, sent again on every (re)connect and instance change
const isStateSnapshot = (message: OutgoingTransportMessage) =>
  !!message.agent || message.instanceManager?.action === 'listInstance';

export class DefaultTransporterManager extends BaseTransporterManager implements TransporterMessaging {
  private ttcMessagesQueue: Queue; // TransporterToController: this queue pass message from transporter to controller
  // ControllerToTransporter: these queues pass messages from controllers to transporters. Each queue is a FIFO
  // that sends one message at a time, so the default (MQTT) transporter has its own: it would otherwise wait
  // behind every queued webhook message, and a webhook backlog can take hours to drain
  private cttMessagesQueue: Queue; // every transporter but the default one
  private cttDefaultMessagesQueue: Queue;

  constructor(clientEvents: ClientEvents) {
    super(clientEvents);
    this.ttcMessagesQueue = new FileQueue(getDataPath('message_queues', 'ttc'), {
      name: 'ttc',
      messageMaxRequeueNumber: 20,
    });
    this.cttMessagesQueue = new FileQueue(getDataPath('message_queues', 'ctt'), {
      name: 'ctt',
    });
    this.cttDefaultMessagesQueue = new FileQueue(getDataPath('message_queues', 'ctt-default'), {
      name: 'ctt.default',
    });
  }

  async sendMessage(message: OutgoingTransportMessage, options?: { transporter?: string }): Promise<void> {
    const transporter = options?.transporter ?? DEFAULT_TRANSPORTER;
    if (isHeartbeat(message)) {
      await this.sendHeartbeat(message, transporter);
      return;
    }
    const queue = transporter === DEFAULT_TRANSPORTER ? this.cttDefaultMessagesQueue : this.cttMessagesQueue;
    await queue.push({ message, transporter });
  }

  // A ping is only worth anything now, while a queued one would reach the backend after its liveness window:
  // send it straight away, and drop it when it cannot go out (the page sends the next one 30s later)
  private async sendHeartbeat(message: OutgoingTransportMessage, transporterName: string) {
    const transporter = this.getTransporter(transporterName);
    if (!transporter) {
      this.logger.warn('heartbeat dropped: transporter not found', { transporter: transporterName });
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        // QoS 0: a ping that cannot go out now is not stored, so it is never replayed after a reconnect
        transporter.send(message, { qos: 0 }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), HEARTBEAT_TIMEOUT_MS);
        }),
      ]);
    } catch (e) {
      this.logger.warn('heartbeat dropped', { sessionId: message.browserInstance?.sessionId, error: String(e) });
    } finally {
      clearTimeout(timer);
    }
  }

  onMessageReceived(cb: (message: IncomingTransportMessage) => Promise<void>): void {
    this.ttcMessagesQueue.onMessage(cb);
  }

  private async sendQueued(data: QueuedMessage, defaultTransporter: Transporter) {
    const transporter = data.transporter ? this.getTransporter(data.transporter) : defaultTransporter;
    if (!transporter) {
      throw new Error('Not found transporter');
    }
    await transporter.send(data.message);
  }

  async init() {
    const defaultTransporter = this.defaultTransporter;
    if (!defaultTransporter) {
      throw new Error('Default transporter not found');
    }
    this.clientEvents.onTransporterStatusChanged.emit('connecting');

    // Register processing callbacks before starting queues
    this.cttMessagesQueue.onMessage(async (data: QueuedMessage) => {
      // Messages for the default transporter only reach this queue from versions that queued every message
      // here. Pings and state snapshots among them are stale by the time they get out: newer ones went out
      // through their own queue, and sending these would overwrite them (e.g. with a tunnel URL now closed)
      const isDefault = (data.transporter ?? DEFAULT_TRANSPORTER) === DEFAULT_TRANSPORTER;
      if (isDefault && (isHeartbeat(data.message) || isStateSnapshot(data.message))) {
        return;
      }
      await this.sendQueued(data, defaultTransporter);
    });
    this.cttDefaultMessagesQueue.onMessage((data: QueuedMessage) => this.sendQueued(data, defaultTransporter));

    // Start queues before connecting transporter to avoid push() before start()
    this.ttcMessagesQueue.start();
    this.cttMessagesQueue.start();
    this.cttDefaultMessagesQueue.start();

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
    (this.cttMessagesQueue as FileQueue).stop();
    (this.cttDefaultMessagesQueue as FileQueue).stop();
    super.close();
  }
}
