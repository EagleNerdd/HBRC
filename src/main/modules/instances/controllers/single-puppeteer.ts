import { Browser, BrowserContext, Cookie, HTTPRequest, Page } from 'puppeteer-core';
import { BrowserInstance } from '@shared/types';
import { TransporterMessaging } from '@main/modules/transporters';
import { ClientEvents } from '@main/modules/events';
import { getDataPath, getLatestUserAgent } from '@main/utils';
import { randomString } from '@shared/utils/random';
import { InstanceCloseReason } from './base';
import { BasePuppeteerInstanceController, PuppeteerInstanceController } from './puppeteer';
import { writeFileAtomic } from '@main/modules/storages/atomicFile';
import { mkdir, readFile, rename } from 'fs/promises';
import { dirname } from 'path';

export class SinglePuppeteerInstanceController extends BasePuppeteerInstanceController {
  public static readonly SaveSessionInterval = 300_000;

  static singletonBrowsers: Map<string, Browser> = new Map();
  // Instances that open at the same time wait for the same browser instead of launching one each
  private static launchingBrowsers: Map<string, Promise<Browser>> = new Map();
  private static browserUsers: Map<Browser, number> = new Map();
  protected _browser?: Browser;
  protected dataFilePath?: string;
  private readonly _onClose: (reason: InstanceCloseReason) => void;
  private _saveSessionInterval: NodeJS.Timeout;
  // Saving before the saved session is back in the context would overwrite the file with a partial session
  private sessionRestored = false;

  constructor(
    instance: BrowserInstance,
    transporterMessaging: TransporterMessaging,
    events: ClientEvents,
    page: Page,
    browser?: Browser,
    context?: BrowserContext,
    private options?: {
      identifier?: string;
      userAgent?: string;
      onClose?: (reason: InstanceCloseReason) => void;
    }
  ) {
    super(instance, transporterMessaging, events, page, context);
    this._browser = browser;
    this._onClose = options?.onClose;
    if (options?.identifier) {
      this.dataFilePath = getDataPath('single_puppeteer_data', `${options.identifier}.json`);
    }
  }

  static async getBrowser(headless: boolean): Promise<Browser> {
    const singletonKey = headless ? 'headless' : 'default';
    let browser = this.singletonBrowsers.get(singletonKey);
    if (!browser) {
      let launching = this.launchingBrowsers.get(singletonKey);
      if (!launching) {
        launching = this.launchSingletonBrowser(singletonKey, headless).finally(() =>
          this.launchingBrowsers.delete(singletonKey)
        );
        this.launchingBrowsers.set(singletonKey, launching);
      }
      browser = await launching;
    }
    this.browserUsers.set(browser, (this.browserUsers.get(browser) ?? 0) + 1);
    return browser;
  }

  private static async launchSingletonBrowser(singletonKey: string, headless: boolean) {
    const { browser } = await PuppeteerInstanceController.launchBrowser(headless);
    this.singletonBrowsers.set(singletonKey, browser);
    browser.on('disconnected', () => {
      if (this.singletonBrowsers.get(singletonKey) === browser) {
        this.singletonBrowsers.delete(singletonKey);
      }
    });
    return browser;
  }

  /**
   * Drop one use taken by getBrowser, closing the browser once nothing uses it.
   */
  private static async releaseBrowser(browser: Browser) {
    const users = (this.browserUsers.get(browser) ?? 1) - 1;
    if (users > 0) {
      this.browserUsers.set(browser, users);
      return;
    }
    this.browserUsers.delete(browser);
    this.singletonBrowsers.forEach((singleton, key) => {
      if (singleton === browser) this.singletonBrowsers.delete(key);
    });
    await browser.close().catch(console.error);
  }

  static async createBrowserContext(
    headless: boolean,
    identifier: string,
    userAgent: string | undefined
  ): Promise<{
    browser: Browser;
    context: BrowserContext;
    page: Page;
  }> {
    const browser = await this.getBrowser(headless);
    let context: BrowserContext | undefined;
    try {
      context = await browser.createBrowserContext();

      const pages = await context.pages();
      const page = pages[0] || (await context.newPage());

      if (!headless) {
        const pages = await browser.defaultBrowserContext().pages();
        for (const page of pages) {
          // Another instance that opens at the same time may close it first
          await page.close().catch(() => undefined);
        }
      }

      if (userAgent) {
        await page.setUserAgent(userAgent);
      }

      await page.evaluateOnNewDocument((id: string) => {
        (window as any).hbrcWindowId = id;
      }, identifier);

      return { browser, context, page };
    } catch (e) {
      await context?.close().catch(console.error);
      await this.releaseBrowser(browser);
      throw e;
    }
  }

  static async createWithBrowser(
    instance: BrowserInstance,
    transporterMessaging: TransporterMessaging,
    clientEvents: ClientEvents,
    options?: {
      show?: boolean;
      identifier?: string;
      onClose?: (reason: InstanceCloseReason) => void;
    }
  ): Promise<SinglePuppeteerInstanceController> {
    const { show, identifier = instance.sessionId || randomString(30), onClose } = options || {};
    const headless = !show;
    const userAgent = instance.userAgent || getLatestUserAgent('windows', 'chrome');

    const opts = { identifier, userAgent, onClose };
    const { browser, context, page } = await this.createBrowserContext(headless, opts.identifier, opts.userAgent);

    instance.sessionId = identifier;
    const controller = new SinglePuppeteerInstanceController(
      instance,
      transporterMessaging,
      clientEvents,
      page,
      browser,
      context,
      opts
    );
    controller.watchClose(browser, page, headless, onClose);
    await controller.postInstanceUpdated({ headless });
    return controller;
  }

  private async switchToHeadless(headless: boolean) {
    await this.postInstanceUpdated({ status: 'Starting', headless });
    try {
      const { browser, context, page } = await SinglePuppeteerInstanceController.createBrowserContext(
        headless,
        this.options.identifier,
        this.options.userAgent
      );
      this._browser = browser;
      this.browser = context;
      this.page = page;
      this.watchClose(browser, page, headless, this._onClose);
      await this.init();
      this.assertBrowserConnected(browser);
      await this.postInstanceUpdated({ status: 'Running' });
    } catch (e) {
      // Skip closeWindow: saving now could overwrite the session file with a half-restored session
      this.sessionRestored = false;
      this.stopSaveSessionInterval();
      await super.closeWindow();
      await this.releaseOwnBrowser();
      await this.postInstanceUpdated({ status: 'Stopped' });
      throw e;
    }
  }

  async showWindow() {
    await this.closeWindow();
    await this.switchToHeadless(false);
  }

  async hideWindow() {
    await this.closeWindow();
    await this.switchToHeadless(true);
  }

  async _initPage(page: Page) {
    await page.setRequestInterception(true);
    page.on('request', this.onRequest.bind(this));
  }

  async init(): Promise<void> {
    await this._initPage(this.page);

    await this.restoreSession(this.page);
    this.sessionRestored = true;
    await this.page.goto(this.instance.url, {
      waitUntil: 'networkidle2',
      timeout: BasePuppeteerInstanceController.PageLoadTimeout,
    });

    if (!this._saveSessionInterval) {
      this._saveSessionInterval = setInterval(
        () => this.saveSessionInBackground().catch(console.error),
        SinglePuppeteerInstanceController.SaveSessionInterval
      );
    }

    await super.init();
  }

  protected async onRequest(request: HTTPRequest) {
    if (request.isNavigationRequest()) {
      const url = new URL(request.url());
      const action = url.searchParams.get('__hbrc');
      if (action) {
        return await request.respond({ status: 200, contentType: 'text/plain', body: 'HBRC Loading ....' });
      }
    }
    await request.continue();
  }

  async saveSessionInBackground() {
    if (!this.sessionRestored) return;
    const page = await this.browser.newPage();
    try {
      await this._initPage(page);
      await this.saveSession(page);
    } catch (e) {
      this.logger.warn('Error saving session', { error: e, sessionId: this.instance.sessionId });
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  /**
   * Save the session before the context closes: from the instance page, or, when that page is gone (the user closed
   * the window), from a new page of the context. Puppeteer emits the page's close event, which stops the instance,
   * before isClosed() turns true, so a failure is the only reliable sign that the page is gone.
   */
  private async saveSessionBeforeClose() {
    // Nothing can be read from a browser that crashed: the last saved session stays
    if (!this.sessionRestored || !this._browser?.connected) return;
    if (!this.page.isClosed() && !this.page.mainFrame().detached) {
      try {
        await this.saveSession(this.page);
        return;
      } catch (e) {
        this.logger.debug('Instance page cannot save the session, using a new page', {
          error: e,
          sessionId: this.instance.sessionId,
        });
      }
    }
    await this.saveSessionInBackground();
  }

  private stopSaveSessionInterval() {
    clearInterval(this._saveSessionInterval);
    this._saveSessionInterval = undefined;
  }

  private async releaseOwnBrowser() {
    const browser = this._browser;
    this._browser = undefined;
    if (browser) {
      await SinglePuppeteerInstanceController.releaseBrowser(browser);
    }
  }

  async closeWindow(): Promise<void> {
    this.unwatchClose();
    this.stopSaveSessionInterval();
    if (!this._browser) {
      // Already closed (a stopped instance being started again): nothing to save or close
      await this.clearJobs();
      return;
    }
    await this.saveSessionBeforeClose().catch((e) =>
      this.logger.warn('Error saving session', { error: e, sessionId: this.instance.sessionId })
    );
    this.sessionRestored = false;
    await super.closeWindow();
    await this.releaseOwnBrowser();
  }

  /**
   * Load one of the instance URL's stub pages (served by onRequest), where the session can be read or written.
   * Bypasses service workers for it: a worker (TikTok has one) answers the navigation itself, so request
   * interception never sees it and the whole site loads instead of the stub.
   */
  private async gotoSessionStub(page: Page, action: 'restore-session' | 'save-session') {
    await page.setBypassServiceWorker(true);
    await page.goto(this.instance.url + `?__hbrc=${action}`, {
      timeout: BasePuppeteerInstanceController.PageLoadTimeout,
    });
  }

  async restoreSession(page: Page) {
    if (!this.dataFilePath) return;
    await this.gotoSessionStub(page, 'restore-session');
    // The instance page itself: init instructions decide about service workers from here on
    await page.setBypassServiceWorker(false);
    let raw: Buffer | null = null;
    try {
      raw = await readFile(this.dataFilePath);
    } catch (e) {
      if (e.code !== 'ENOENT') {
        throw e;
      }
      return;
    }
    let session: { cookies: Cookie[]; localStorage: Record<string, string> };
    try {
      session = JSON.parse(raw.toString());
    } catch (e) {
      // A file that is not valid (older versions could leave one cut short) would fail every start: keep it aside and
      // start without a session, so the next save writes a good one
      const corruptPath = `${this.dataFilePath}.corrupt-${Date.now()}`;
      this.logger.error('Session file is not valid, starting without it', {
        error: e,
        sessionId: this.instance.sessionId,
        corruptPath,
      });
      await rename(this.dataFilePath, corruptPath).catch(() => undefined);
      return;
    }
    const { cookies = [], localStorage = {} } = session ?? ({} as typeof session);
    await page.setCookie(...cookies);
    await page.evaluate(
      (items) => Object.keys(items).forEach((key) => window.localStorage.setItem(key, items[key])),
      localStorage
    );
  }

  async saveSession(page: Page) {
    if (!this.dataFilePath) return;
    await this.gotoSessionStub(page, 'save-session');
    const cookies = await page.cookies();
    const localStorage = JSON.parse(await page.evaluate(() => JSON.stringify(window.localStorage))) as Record<
      string,
      string
    >;
    await mkdir(dirname(this.dataFilePath), { recursive: true });
    await writeFileAtomic(this.dataFilePath, JSON.stringify({ cookies, localStorage }));
  }
}
