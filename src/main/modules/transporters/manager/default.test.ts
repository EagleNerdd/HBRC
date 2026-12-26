import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TransporterType } from '@main/modules/transporters/manager/base';
import { closeQueues } from '@main/modules/queue.testHelper';
import { DefaultTransporterManager } from './default';

let dataPath: string;
let manager: DefaultTransporterManager;

vi.mock('@main/utils', () => ({ getDataPath: (...paths: string[]) => join(dataPath, ...paths) }));
vi.mock('@main/logging', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const message = (id: string): any => ({ browserInstance: { action: 'postMessage', payload: { id } } });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  dataPath = await mkdtemp(join(tmpdir(), 'hbrc-transporters-'));
});

afterEach(async () => {
  vi.useRealTimers();
  const { cttMessagesQueues, ttcMessagesQueue, legacyCttMessagesQueue } = manager as any;
  await closeQueues([...cttMessagesQueues.values(), ttcMessagesQueue, legacyCttMessagesQueue]);
  await rm(dataPath, { recursive: true, force: true, maxRetries: 5 });
});

it('does not send what expired while disconnected from the server', async () => {
  const events: any = { onTransporterStatusChanged: { listen: vi.fn(), emit: vi.fn() } };
  manager = new DefaultTransporterManager(events);
  const sent: string[] = [];
  const connect = async () => {
    const transporter: any = manager.createTransporter('default', TransporterType.DUMMY);
    transporter.send = async (data: any) => void sent.push(data.browserInstance.payload.id);
    await manager.init();
  };

  await connect();
  await manager.sendMessage(message('online'), { retry: false, ttlSeconds: 30 });
  await vi.waitFor(() => expect(sent).toEqual(['online']), { timeout: 8000 });

  manager.close();
  await manager.sendMessage(message('expired'), { retry: false, ttlSeconds: 30 });
  await manager.sendMessage(message('no ttl'));
  vi.setSystemTime(Date.now() + 60_000);
  await manager.sendMessage(message('last'), { retry: false, ttlSeconds: 30 });
  await connect();
  await vi.waitFor(() => expect(sent).toContain('last'), { timeout: 8000 });
  expect(sent).toEqual(['online', 'no ttl', 'last']);
  manager.close();
}, 20000);
