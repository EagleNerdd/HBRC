import { AddressInfo, createServer, Server } from 'net';
import { Aedes } from 'aedes';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MqttTransporter } from './mqtt';

vi.mock('@main/logging', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const message = (id: string): any => ({ browserInstance: { action: 'postMessage', payload: { id } } });

describe('MqttTransporter', () => {
  let broker: Aedes;
  let server: Server;
  let port: number;
  let transporters: MqttTransporter[];
  // What clients published, without the broker's own messages
  let published: any[];
  // Set to keep messages without a confirmation
  let onAuthorizePublish: ((confirm: () => void) => void) | undefined;

  const startServer = async (onPort = 0) => {
    broker = await Aedes.createBroker();
    broker.authorizePublish = (_client, _packet, callback) => {
      if (onAuthorizePublish) onAuthorizePublish(() => callback(null));
      else callback(null);
    };
    broker.on('publish', (packet, client) => {
      if (client) published.push({ topic: packet.topic, data: JSON.parse(packet.payload.toString()) });
    });
    server = createServer(broker.handle);
    await new Promise<void>((resolve) => server.listen(onPort, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  };

  const stopServer = async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    await new Promise<void>((resolve) => broker.close(resolve));
    await closed;
  };

  const createTransporter = (options = {}) => {
    const transporter = new MqttTransporter('default', {
      url: `mqtt://127.0.0.1:${port}`,
      clientId: 'agent-1',
      username: 'user',
      password: 'password',
      publishTopic: 'agent/1/out',
      subscribeTopics: ['agent/1/in'],
      ...options,
    });
    transporters.push(transporter);
    return transporter;
  };

  const connect = async (transporter: MqttTransporter) => {
    const onConnected = vi.fn(async () => undefined);
    const subscribed = new Promise((resolve) => broker.once('subscribe', resolve));
    transporter.onConnected(onConnected);
    transporter.connect();
    await subscribed;
    return onConnected;
  };

  const publishToAgent = (payload: string) =>
    new Promise<void>((resolve, reject) =>
      broker.publish(
        { cmd: 'publish', topic: 'agent/1/in', payload: Buffer.from(payload), qos: 1, retain: false, dup: false },
        (e) => (e ? reject(e) : resolve())
      )
    );

  beforeEach(async () => {
    transporters = [];
    published = [];
    onAuthorizePublish = undefined;
    await startServer();
  });

  afterEach(async () => {
    transporters.forEach((t) => t.disconnect());
    await stopServer();
  });

  it('publishes messages, with the extra data of the connection', async () => {
    const transporter = createTransporter({ extraData: { sign: 'abc' } });
    await connect(transporter);
    await transporter.send(message('1'));
    // The broker confirms a message just before it reports it
    await vi.waitFor(() =>
      expect(published).toEqual([{ topic: 'agent/1/out', data: { ...message('1'), extra: { sign: 'abc' } } }])
    );
  });

  it('hands over the messages it receives, and skips what is not JSON', async () => {
    const transporter = createTransporter();
    const received: any[] = [];
    transporter.onReceive(async (data) => void received.push(data));
    await connect(transporter);
    await publishToAgent('not json');
    await publishToAgent('{"controlInstance":{"sessionId":"s1"}}');
    await vi.waitFor(() => expect(received).toEqual([{ controlInstance: { sessionId: 's1' } }]));
  });

  it('refuses to send before it is connected, so that the queue keeps the message', async () => {
    const transporter = createTransporter();
    await expect(transporter.send(message('1'))).rejects.toThrow('not connected');
    expect(published).toEqual([]);
  });

  it('waits for the confirmation of a message', async () => {
    let confirm: () => void;
    onAuthorizePublish = (c) => (confirm = c);
    const transporter = createTransporter();
    await connect(transporter);
    const onSent = vi.fn();
    const sending = transporter.send(message('1')).then(onSent);
    await vi.waitFor(() => expect(confirm).toBeDefined());
    expect(onSent).not.toHaveBeenCalled();
    confirm();
    await sending;
    expect(onSent).toHaveBeenCalled();
  });

  it('closes the connection and fails the unconfirmed messages when it disconnects', async () => {
    const onWaiting = vi.fn();
    onAuthorizePublish = onWaiting;
    const transporter = createTransporter();
    await connect(transporter);
    const results = Promise.allSettled([transporter.send(message('1')), transporter.send(message('2'))]);
    await vi.waitFor(() => expect(onWaiting).toHaveBeenCalled());

    transporter.disconnect();
    expect((await results).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    await vi.waitFor(() => expect(broker.connectedClients).toBe(0));
    await expect(transporter.send(message('3'))).rejects.toThrow();
  });

  it('connects again by itself after the server was away', async () => {
    const transporter = createTransporter();
    const onConnected = await connect(transporter);
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));

    await stopServer();
    await vi.waitFor(() => expect((transporter as any).mqttClient.connected).toBe(false));
    await expect(transporter.send(message('offline'))).rejects.toThrow('not connected');
    await startServer(port);

    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledTimes(2), { timeout: 8000 });
    await transporter.send(message('online'));
    await vi.waitFor(() => expect(published.map((p) => p.data)).toEqual([message('online')]));
  }, 15_000);
});
