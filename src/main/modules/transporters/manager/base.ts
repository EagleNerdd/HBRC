import { IncomingTransportMessage, OutgoingTransportMessage } from '@shared/types/message';
import {
  DummyTransporter,
  HttpTransporter,
  HttpTransporterOptions,
  MqttTransporter,
  MqttTransporterOptions,
  Transporter,
} from '../backend';
import { Logger } from '@main/logging';
import { ClientEvents } from 'main/modules/events';
import { TransporterStatus } from 'shared/types/transporter';

export enum TransporterType {
  HTTP = 'http',
  MQTT = 'mqtt',
  DUMMY = 'dummy',
}

export type TransporterOptions = HttpTransporterOptions | MqttTransporterOptions;

export type TransportersOptions = {
  [key: string]: {
    type: TransporterType;
    options: TransporterOptions;
  };
};

export interface TransporterManager {
  init(): Promise<void>;
  createTransporter(name: string, type: TransporterType, options?: TransporterOptions): Transporter;
  getTransporter(name?: string): Transporter;
  close(): void;
  getStatus(): TransporterStatus;
}

export type SendMessageOptions = {
  transporter?: string;
  /**
   * Set to false to drop the message when it cannot be sent, instead of sending it again later. For messages that a
   * newer one replaces anyway: a retried one could arrive after it
   */
  retry?: boolean;
  /**
   * Drop the message when it is still waiting to be sent after this many seconds. For messages that only mean something
   * at the time they are sent. Without it, a message waits as long as needed
   */
  ttlSeconds?: number;
};

export interface TransporterMessaging {
  sendMessage(message: OutgoingTransportMessage, options?: SendMessageOptions): Promise<void>;
  onMessageReceived(cb: (message: IncomingTransportMessage) => Promise<void>): void;
}

export class BaseTransporterManager implements TransporterManager {
  protected transporters: { [key: string]: Transporter } = {};
  protected defaultTransporterStatus: TransporterStatus = 'disconnected';
  protected logger: Logger;

  constructor(protected readonly clientEvents: ClientEvents) {
    this.clientEvents.onTransporterStatusChanged.listen((status) => {
      this.defaultTransporterStatus = status;
    });
  }

  getStatus(): TransporterStatus {
    return this.defaultTransporterStatus;
  }

  createTransporter(name: string, type: TransporterType, options?: TransporterOptions): Transporter {
    let transporter: Transporter;
    if (type === TransporterType.HTTP) {
      transporter = new HttpTransporter(name, options as HttpTransporterOptions);
    } else if (type == TransporterType.MQTT) {
      transporter = new MqttTransporter(name, options as MqttTransporterOptions);
    } else if (type == TransporterType.DUMMY) {
      transporter = new DummyTransporter(name);
    }
    // Otherwise the replaced one would stay connected, with the same MQTT client id for example
    this.transporters[name]?.disconnect();
    this.transporters[name] = transporter;
    return transporter;
  }
  getTransporter(name: string): Transporter {
    return this.transporters[name];
  }
  async init() {}

  get defaultTransporter() {
    return this.transporters['default'];
  }

  close(): void {
    for (const [k, transporter] of Object.entries(this.transporters)) {
      transporter.disconnect();
      if (k == 'default') {
        this.clientEvents.onTransporterStatusChanged.emit('disconnected');
      }
    }
  }
}
