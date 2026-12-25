import getPort from 'get-port';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotFoundError } from '@shared/errors';
import { HttpServer } from './index';

vi.mock('@main/logging', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

describe('HttpServer', () => {
  const onMessage = vi.fn();
  let server: HttpServer;
  let url: string;

  const post = async (body: string) => {
    const res = await fetch(`${url}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    return { status: res.status, body: await res.json() };
  };

  beforeEach(async () => {
    onMessage.mockReset();
    server = new HttpServer(onMessage);
    const port = await getPort({ host: '127.0.0.1' });
    await server.listen(port);
    url = `http://127.0.0.1:${port}`;
  });

  afterEach(() => server.close());

  // The check of the tunnel's public URL relies on this answer
  it('tells that it is healthy', async () => {
    const res = await fetch(`${url}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('answers a message with its result', async () => {
    onMessage.mockResolvedValue([1, null]);
    const message = { controlInstance: { sessionId: 's1', instructions: [] } };
    expect(await post(JSON.stringify(message))).toEqual({ status: 200, body: { success: true, data: [1, null] } });
    expect(onMessage).toHaveBeenCalledWith(message);
  });

  it('answers an app error with its status and code', async () => {
    onMessage.mockRejectedValue(new NotFoundError('no such instance'));
    expect(await post('{}')).toEqual({
      status: 400,
      body: { success: false, error: { code: 'not_found', message: 'no such instance' } },
    });
  });

  it('answers any other error with status 500', async () => {
    onMessage.mockRejectedValue(new Error('page crashed'));
    expect(await post('{}')).toEqual({
      status: 500,
      body: { success: false, error: { code: 'unknown', message: 'page crashed' } },
    });
  });

  it('refuses a body that is not JSON', async () => {
    expect((await post('{oops')).status).toBe(400);
    expect(onMessage).not.toHaveBeenCalled();
  });
});
