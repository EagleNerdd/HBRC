import { mkdtemp, rm } from 'fs/promises';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { Browser } from 'puppeteer-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Event } from '@shared/event';
import { sleep } from '@shared/utils/time';
import { BrowserInstanceStatus, BrowserInstanceType } from '@shared/types';
import { PuppeteerInstanceController } from './controllers/puppeteer';
import { SinglePuppeteerInstanceController } from './controllers/single-puppeteer';
import BrowserInstanceManager from './manager';
import { RESTART_DELAYS_SECONDS } from './restarter';

let dataPath: string;
let isQuitting = false;

vi.mock('@main/utils', () => ({
  getDataPath: (...paths: string[]) => join(dataPath, ...paths),
  getLatestUserAgent: () => null,
  isAppQuitting: () => isQuitting,
}));
vi.mock('@main/logging', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
// Needs Electron
vi.mock('./controllers/electron', () => ({ ElectronInstanceController: {} }));

// Runs a real headless Chrome (CHROME_PATH, or the installed one) on a local page, and kills it
describe('an instance whose browser crashes', { timeout: 60_000 }, () => {
  let server: Server;
  let manager: BrowserInstanceManager;
  let statuses: Record<string, BrowserInstanceStatus[]>;
  let messages: any[];
  // Only shorter: restarter.test.ts checks the delays
  RESTART_DELAYS_SECONDS.fill(0.5);
  const launch = vi.spyOn(PuppeteerInstanceController, 'launchBrowser');

  const add = async (id: string, type: BrowserInstanceType) => {
    const { port } = server.address() as AddressInfo;
    // The init instruction shows that the instance is set up again, not only its browser
    const initInstructions = [{ command: 'browserEval', args: ['window.isSetUp = true'] }];
    const instance = { sessionId: id, name: id, type, url: `http://127.0.0.1:${port}/`, initInstructions };
    (manager as any).saveInstance(instance);
    await manager.startInstance(id);
  };
  const browserOf = (id: string): Browser => {
    const controller = manager.getController(id) as any;
    return controller._browser ?? controller.browser;
  };
  const kill = (id: string) => browserOf(id).process().kill('SIGKILL');
  const isSetUp = (id: string) => manager.getController(id).browserEval('window.isSetUp');
  const waitForStatus = (id: string, status: BrowserInstanceStatus) =>
    vi.waitFor(async () => expect((await manager.getInstance(id)).status).toBe(status), { timeout: 30_000 });

  beforeEach(async () => {
    isQuitting = false;
    statuses = {};
    messages = [];
    launch.mockClear();
    dataPath = await mkdtemp(join(tmpdir(), 'hbrc-manager-'));
    server = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end('<title>test page</title>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const events: any = { onInstanceUpdated: new Event(), onInstanceMessage: new Event() };
    const messaging: any = { sendMessage: async (msg: any) => messages.push(msg), onMessageReceived: vi.fn() };
    manager = new BrowserInstanceManager(messaging, events);
    await manager.init({} as Browser);
    events.onInstanceUpdated.listen(({ sessionId, updated }: any) => {
      if (updated.status) (statuses[sessionId] ??= []).push(updated.status);
    });
  });

  afterEach(async () => {
    await manager.stopAllInstances();
    server.closeAllConnections();
    server.close();
    await rm(dataPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('is opened again by itself, headless as before, and set up again', async () => {
    await add('a', 'puppeteer');
    const crashed = browserOf('a');
    kill('a');
    await waitForStatus('a', 'Restarting');
    const waiting = await manager.getInstance('a');
    expect(waiting.restart).toMatchObject({ attempt: 1, maxAttempts: 10 });
    expect(waiting.statusReason).toBe('The browser closed unexpectedly');
    // What the app shows stays out of what it sends
    await manager.pushListInstanceMessage();
    const [sent] = messages[messages.length - 1].instanceManager.payload.instances;
    expect(sent.status).toBe('Restarting');
    expect(sent).not.toHaveProperty('restart');
    expect(sent).not.toHaveProperty('statusReason');

    await waitForStatus('a', 'Running');
    expect(browserOf('a')).not.toBe(crashed);
    expect(await isSetUp('a')).toBe(true);
    const instance = await manager.getInstance('a');
    expect(instance.headless).toBe(true);
    expect(instance.restart).toBeUndefined();
    expect(instance.statusReason).toBeUndefined();
  });

  it('shares one new browser with the other instances of the browser that crashed', async () => {
    await add('a', 'single-puppeteer');
    await add('b', 'single-puppeteer');
    expect(browserOf('a')).toBe(browserOf('b'));
    expect(launch).toHaveBeenCalledTimes(1);
    kill('a');
    await Promise.all([waitForStatus('a', 'Restarting'), waitForStatus('b', 'Restarting')]);
    await Promise.all([waitForStatus('a', 'Running'), waitForStatus('b', 'Running')]);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(browserOf('a')).toBe(browserOf('b'));
    expect([await isSetUp('a'), await isSetUp('b')]).toEqual([true, true]);
    await manager.stopInstance('a');
    expect(await isSetUp('b')).toBe(true);
    expect(SinglePuppeteerInstanceController.singletonBrowsers.size).toBe(1);
  });

  it('opens at once when the user asks, and stays closed when the user stops or deletes it', async () => {
    await add('a', 'puppeteer');
    kill('a');
    await waitForStatus('a', 'Restarting');
    launch.mockClear();
    await manager.startInstance('a');
    expect((await manager.getInstance('a')).status).toBe('Running');
    expect((await manager.getInstance('a')).headless).toBe(true);
    expect(launch).toHaveBeenCalledTimes(1);

    kill('a');
    await waitForStatus('a', 'Restarting');
    // The second crash in a row waits longer
    expect((await manager.getInstance('a')).restart.attempt).toBe(2);
    await manager.stopInstance('a');
    await sleep(1000);
    expect(launch).toHaveBeenCalledTimes(1);
    expect((await manager.getInstance('a')).status).toBe('Stopped');

    await manager.startInstance('a');
    kill('a');
    await waitForStatus('a', 'Restarting');
    await manager.removeInstance('a');
    await sleep(1000);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('counts a crash while opening again as a failed try', async () => {
    await add('a', 'puppeteer');
    launch.mockImplementationOnce(async () => {
      throw new Error('no browser');
    });
    kill('a');
    await vi.waitFor(async () => expect((await manager.getInstance('a')).restart?.attempt).toBe(2), {
      timeout: 20_000,
    });
    // Killed while its init instructions run, whose errors are only logged
    const controller = manager.getController('a') as any;
    const executeInstructions = controller.executeInstructions.bind(controller);
    controller.executeInstructions = async (instructions: any) => {
      controller.executeInstructions = executeInstructions;
      kill('a');
      return executeInstructions(instructions);
    };
    await expect(manager.startInstance('a')).rejects.toThrow();
    expect(await manager.getInstance('a')).toMatchObject({ status: 'Restarting', restart: { attempt: 3 } });
  });

  it('stays closed when its page was closed, or when the app is quitting', async () => {
    await add('a', 'puppeteer');
    await (manager.getController('a') as any).page.close();
    await waitForStatus('a', 'Stopped');
    expect(statuses['a']).not.toContain('Restarting');

    await manager.startInstance('a');
    isQuitting = true;
    const browserProcess = browserOf('a').process();
    kill('a');
    await vi.waitFor(() => expect(browserProcess.signalCode).toBe('SIGKILL'));
    await sleep(1000);
    expect(statuses['a']).not.toContain('Restarting');
  });

  it('keeps the latest session when the app quits while it runs', async () => {
    await add('a', 'single-puppeteer');
    await add('b', 'puppeteer');
    for (const id of ['a', 'b']) {
      await manager.getController(id).browserEval("document.cookie = 'login=yes; max-age=3600'");
    }
    const browsers = ['a', 'b'].map(browserOf);
    isQuitting = true;
    await manager.closeAllBeforeQuit();
    expect(browsers.map((browser) => browser.connected)).toEqual([false, false]);
    isQuitting = false;
    for (const id of ['a', 'b']) {
      await manager.startInstance(id);
      expect(await manager.getController(id).browserEval('document.cookie')).toBe('login=yes');
    }
  });
});
