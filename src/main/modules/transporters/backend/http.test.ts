import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpTransporter } from './http';

vi.mock('@main/logging', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const message = (id: string): any => ({ browserInstance: { action: 'postMessage', payload: { id } } });

describe('HttpTransporter', () => {
  let server: Server;
  let url: string;
  let transporters: HttpTransporter[];
  let requests: { method: string; url: string; headers: IncomingMessage['headers']; body: any }[];
  let answer: (res: ServerResponse) => void;

  const createTransporter = (options: ConstructorParameters<typeof HttpTransporter>[1]) => {
    const transporter = new HttpTransporter('webhook', options);
    transporters.push(transporter);
    return transporter;
  };

  beforeEach(async () => {
    transporters = [];
    requests = [];
    answer = (res) => res.end('{}');
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, headers: req.headers, body: body && JSON.parse(body) });
        res.setHeader('content-type', 'application/json');
        answer(res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  });

  afterEach(async () => {
    transporters.forEach((t) => t.disconnect());
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  describe('pusher', () => {
    it('posts messages with the params, headers and extra data of the connection', async () => {
      const transporter = createTransporter({
        pusher: { url, params: { agent: '1' }, headers: { 'x-token': 'abc' } },
        extraData: { sign: 'def' },
      });
      await transporter.send(message('1'));
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: 'POST',
        url: expect.stringMatching(/^\/hook\/?\?agent=1$/),
        headers: { 'x-token': 'abc', 'content-type': expect.stringContaining('application/json') },
        body: { ...message('1'), extra: { sign: 'def' } },
      });
    });

    it.each([400, 500, 503])('fails on status %i, so that the queue keeps the message', async (status) => {
      answer = (res) => {
        res.statusCode = status;
        res.end('{}');
      };
      await expect(createTransporter({ pusher: { url } }).send(message('1'))).rejects.toThrow(`${status}`);
    });

    it('fails when the server does not answer in time', async () => {
      answer = () => undefined;
      const transporter = createTransporter({ pusher: { url }, timeoutSeconds: 0.2 });
      await expect(transporter.send(message('1'))).rejects.toThrow('timeout');
    });

    it('fails when the server cannot be reached', async () => {
      const transporter = createTransporter({ pusher: { url } });
      await new Promise((resolve) => server.close(resolve));
      await expect(transporter.send(message('1'))).rejects.toThrow();
      expect(requests).toEqual([]);
    });

    it.each([0, -1, NaN, '5' as any])('still sends when timeoutSeconds is not valid (%s)', async (timeoutSeconds) => {
      answer = (res) => setTimeout(() => res.end('{}'), 50);
      await createTransporter({ pusher: { url }, timeoutSeconds }).send(message('1'));
      expect(requests).toHaveLength(1);
    });

    it('ignores messages when the connection has no pusher', async () => {
      await createTransporter({}).send(message('1'));
      expect(requests).toEqual([]);
    });
  });

  describe('puller', () => {
    it('hands over what it pulls, goes on after an error, and stops when it disconnects', async () => {
      let count = 0;
      answer = (res) => {
        count++;
        if (count === 2) res.statusCode = 500;
        res.end(JSON.stringify({ count }));
      };
      const received: any[] = [];
      const onConnected = vi.fn(async () => undefined);
      const transporter = createTransporter({ puller: { url, intervalSeconds: 0.05 } });
      transporter.onReceive(async (data) => void received.push(data));
      transporter.onConnected(onConnected);
      transporter.connect();
      expect(onConnected).toHaveBeenCalledTimes(1);

      await vi.waitFor(() => expect(received).toContainEqual({ count: 3 }), { timeout: 5000 });
      expect(received).not.toContainEqual({ count: 2 });

      transporter.disconnect();
      // One request may still be on its way
      await new Promise((resolve) => setTimeout(resolve, 100));
      const total = requests.length;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(requests).toHaveLength(total);
    });
  });
});
