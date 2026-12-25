import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { Browser } from 'puppeteer-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SinglePuppeteerInstanceController } from './single-puppeteer';

let dataPath: string;

vi.mock('@main/utils', () => ({
  getDataPath: (...paths: string[]) => join(dataPath, ...paths),
  getLatestUserAgent: () => null,
}));
vi.mock('@main/logging', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const SESSION_ID = 'session-1';

// Runs a real headless Chrome (CHROME_PATH, or the installed one) on a local page. Like in the app, the instances share
// it. The tests keep it open between them, since opening it takes seconds
describe('session of a single-puppeteer instance', { timeout: 60_000 }, () => {
  let server: Server;
  let url: string;
  let controllers: SinglePuppeteerInstanceController[];

  const sessionDir = () => join(dataPath, 'single_puppeteer_data');
  const sessionFile = () => join(sessionDir(), `${SESSION_ID}.json`);
  const readSession = async () => JSON.parse(await readFile(sessionFile(), 'utf-8'));
  const writeSession = async (content: string) => {
    await mkdir(sessionDir(), { recursive: true });
    await writeFile(sessionFile(), content);
  };

  const createController = async (onClose?: () => void) => {
    const instance: any = { sessionId: SESSION_ID, name: 'test', url };
    const events: any = { onInstanceUpdated: { emit: vi.fn() }, onInstanceMessage: { emit: vi.fn() } };
    const messaging: any = { sendMessage: vi.fn() };
    const controller = await SinglePuppeteerInstanceController.createWithBrowser(instance, messaging, events, {
      show: false,
      identifier: SESSION_ID,
      onClose,
    });
    controllers.push(controller);
    return controller;
  };

  const start = async (onClose?: () => void) => {
    const controller = await createController(onClose);
    await controller.init();
    return controller;
  };

  const logIn = (controller: SinglePuppeteerInstanceController) =>
    controller.browserEval(`localStorage.setItem('user', 'Ann'); document.cookie = 'token=abc; max-age=3600'; true`);
  const getLogin = (controller: SinglePuppeteerInstanceController) =>
    controller.browserEval(`({ user: localStorage.getItem('user'), cookie: document.cookie })`);

  let browser: Browser;
  beforeAll(async () => {
    browser = await SinglePuppeteerInstanceController.getBrowser(true);
  }, 60_000);
  afterAll(() => (SinglePuppeteerInstanceController as any).releaseBrowser(browser), 60_000);

  beforeEach(async () => {
    controllers = [];
    dataPath = await mkdtemp(join(tmpdir(), 'hbrc-session-'));
    server = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end('<title>test page</title>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterEach(async () => {
    for (const controller of controllers) await controller.destroy();
    server.closeAllConnections();
    server.close();
    await rm(dataPath, { recursive: true, force: true, maxRetries: 5 });
  });

  it('saves the session when the instance stops, and restores it on the next start', async () => {
    const first = await start();
    expect(await getLogin(first)).toEqual({ user: null, cookie: '' });
    await logIn(first);
    await first.destroy();
    expect(await readSession()).toMatchObject({
      cookies: [expect.objectContaining({ name: 'token', value: 'abc' })],
      localStorage: { user: 'Ann' },
    });
    expect(await readdir(sessionDir())).toEqual([`${SESSION_ID}.json`]);

    expect(await getLogin(await start())).toEqual({ user: 'Ann', cookie: 'token=abc' });
  });

  it('saves the session while the instance runs, without touching its page', async () => {
    const controller = await start();
    await logIn(controller);
    await controller.browserEval('window.stillHere = true');
    await controller.saveSessionInBackground();
    expect((await readSession()).localStorage).toEqual({ user: 'Ann' });
    expect(await controller.browserEval('window.stillHere')).toBe(true);
  });

  it('saves the session when the page was closed', async () => {
    const onClose = vi.fn();
    const controller = await start(onClose);
    await logIn(controller);
    await (controller as any).page.close();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    await controller.destroy();
    expect((await readSession()).localStorage).toEqual({ user: 'Ann' });
  });

  it('starts without a session file that is not valid, and keeps that file aside', async () => {
    await writeSession('{"cookies":[{"na');
    const controller = await start();
    expect(await getLogin(controller)).toEqual({ user: null, cookie: '' });
    const files = await readdir(sessionDir());
    expect(files).toEqual([expect.stringMatching(/^session-1\.json\.corrupt-\d+$/)]);
    expect(await readFile(join(sessionDir(), files[0]), 'utf-8')).toBe('{"cookies":[{"na');
  });

  it('does not overwrite the saved session when the site cannot be reached', async () => {
    const saved = JSON.stringify({ cookies: [], localStorage: { user: 'Ann' } });
    await writeSession(saved);
    const controller = await createController();
    // The session pages are answered inside the browser: only going to the site itself fails
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await expect(controller.init()).rejects.toThrow('ERR_CONNECTION_REFUSED');
    await controller.destroy();
    expect(JSON.parse(await readFile(sessionFile(), 'utf-8'))).toEqual(JSON.parse(saved));
  });
});
