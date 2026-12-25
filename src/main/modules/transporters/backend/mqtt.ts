import { ISubscriptionMap, MqttClient } from 'mqtt';
import { allowInsecureTls, BaseTransporter, BaseTransporterOptions } from './base';

const mqtt = require('mqtt');

export type MqttTransporterOptions = {
  url: string;
  clientId: string;
  username: string;
  password: string;
  publishTopic: string;
  subscribeTopics: string[];
  qos?: 0 | 1 | 2;
} & BaseTransporterOptions;

export class MqttTransporter extends BaseTransporter {
  private mqttClient?: MqttClient;
  // Messages that the broker has not confirmed yet
  private pendingRejects = new Set<(e: Error) => void>();
  constructor(
    protected name: string,
    protected readonly options: MqttTransporterOptions
  ) {
    super(name, options);
    if (options.qos === undefined) {
      options.qos = 1;
    }
  }

  protected _disconnect(): void {
    if (this.mqttClient) {
      // Without force, the client waits for the broker to confirm every message, and stays open if that never comes
      this.mqttClient.end(true);
    }
    // A closed client does not call back for these messages, which would block their sender forever
    this.pendingRejects.forEach((reject) => reject(new Error('mqtt client disconnected')));
    this.pendingRejects.clear();
  }

  protected _connect(): void {
    this.logger.debug('connect mqtt', { mqttOptions: this.options });
    const { url, username, password, subscribeTopics, clientId, qos } = this.options;
    const client = mqtt.connect(url, {
      username: username,
      password: password,
      clientId: clientId,
      protocolVersion: 4,
      clean: qos == 0,
      connectTimeout: 30000,
      keepalive: 30,
      rejectUnauthorized: !allowInsecureTls,
    });
    const subscribeTopicsMap = subscribeTopics.reduce((acc: ISubscriptionMap, topic) => {
      acc[topic] = { qos: qos };
      return acc;
    }, {});
    this.mqttClient = client;
    client.on('connect', () => {
      this.logger.debug('mqtt connected', { subscribeTopicsMap });
      client.subscribe(subscribeTopicsMap);
      this.onConnectedCallback && this.onConnectedCallback();
    });
    client.on('message', this.onMessage.bind(this));
    client.on('disconnect', (e) => {
      this.logger.debug('mqtt disconnected', e);
    });
    client.on('error', (e: Error) => {
      this.logger.error('mqtt error', { error: e.toString() });
    });
  }

  async _send(data: any) {
    if (!this.mqttClient?.connected) {
      throw new Error('mqtt client not connected');
    }
    const { publishTopic, qos } = this.options;
    const message = JSON.stringify(data);
    await new Promise<void>((resolve, reject) => {
      this.pendingRejects.add(reject);
      this.mqttClient.publish(publishTopic, message, { qos }, (err) => {
        this.pendingRejects.delete(reject);
        if (err) reject(err);
        else resolve();
      });
    });
    this.logger.debug('send message success', { message, publishTopic });
  }

  private onMessage(topic: string, message: Buffer) {
    const msg = this.parseMessage(message);
    this.logger.debug('mqtt receive message', { topic, message: msg });
    if (this.onReceiveCallback && msg) {
      this.onReceiveCallback(msg);
    }
  }

  private parseMessage(message: Buffer) {
    try {
      return JSON.parse(message.toString());
    } catch (e) {
      return null;
    }
  }
}
