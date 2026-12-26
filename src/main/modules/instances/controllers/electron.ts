import { Browser, Page } from 'puppeteer-core';
import { BrowserWindow } from 'electron';
import { BrowserInstance } from '@shared/types';
import { ClientEvents } from '@main/modules/events';
import { TransporterMessaging } from '@main/modules/transporters';
import { InstanceCloseReason } from './base';
import { BasePuppeteerInstanceController } from './puppeteer';
import { getLatestUserAgent, isAppQuitting, isDebugging } from '@main/utils';
import { randomString } from '@shared/utils/random';
import { createLogger } from '@main/logging';

const logger = createLogger('electronInstanceController');

export class ElectronInstanceController extends BasePuppeteerInstanceController {
  private onCloseCallback?: () => void;
  private renderProcessGoneListener?: () => void;

  constructor(
    instance: BrowserInstance,
    transporterMessaging: TransporterMessaging,
    clientEvents: ClientEvents,
    page: Page,
    private window: BrowserWindow,
    onClose?: (reason: InstanceCloseReason) => void,
    private appBrowser?: Browser
  ) {
    super(instance, transporterMessaging, clientEvents, page);
    this.onCloseCallback = () => {
      onClose?.('closed');
      this.tryDestroyWindow();
    };
    this.renderProcessGoneListener = () => {
      onClose?.('closed');
      this.tryDestroyWindow();
    };
    window.on('closed', this.onCloseCallback);
    window.webContents.on('render-process-gone', this.renderProcessGoneListener);
  }

  static async createWithWindow(
    browser: Browser,
    instance: BrowserInstance,
    transporterMessaging: TransporterMessaging,
    clientEvents: ClientEvents,
    options?: {
      show?: boolean;
      hideOnClose?: boolean;
      identifier?: string;
      onClose?: (reason: InstanceCloseReason) => void;
    }
  ): Promise<ElectronInstanceController> {
    const { show, hideOnClose, identifier = instance.sessionId || randomString(30), onClose } = options || {};

    const window = new BrowserWindow({
      show: !!show,
      autoHideMenuBar: true,
      webPreferences: {
        partition: `persist:${identifier}`,
        allowRunningInsecureContent: true,
        webSecurity: false,
        // Instances work in the background: otherwise the timers of a page whose window is hidden, or behind another
        // one, run as rarely as once a minute
        backgroundThrottling: false,
      },
    });

    if (hideOnClose) {
      window.on('close', (e) => {
        if (isAppQuitting()) return;
        e.preventDefault();
        window.hide();
      });
    }

    const userAgent = instance.userAgent || getLatestUserAgent('windows', 'chrome');
    await window.loadURL(instance.url, { userAgent });
    await window.webContents.executeJavaScript(`window.hbrcWindowId = '${identifier}'`);

    if (isDebugging()) {
      window.webContents.openDevTools({ mode: 'undocked' });
    }

    const page = await ElectronInstanceController.getPageFromBrowser(browser, window, identifier);
    if (!page) {
      window.close();
      throw new Error('Failed to get page from browser');
    }

    instance.sessionId = identifier;
    return new ElectronInstanceController(instance, transporterMessaging, clientEvents, page, window, onClose, browser);
  }

  /**
   * The DevTools target id of the window's page. Unlike window.hbrcWindowId it does not change when the page
   * navigates (a login redirect, for one).
   */
  private static async getWindowTargetId(window: BrowserWindow): Promise<string | undefined> {
    const debuggerApi = window.webContents.debugger;
    const attachHere = !debuggerApi.isAttached();
    try {
      if (attachHere) debuggerApi.attach();
      const { targetInfo } = await debuggerApi.sendCommand('Target.getTargetInfo');
      return targetInfo?.targetId;
    } catch (e) {
      logger.warn('Could not read the window target id', { error: e });
      return undefined;
    } finally {
      if (attachHere) {
        try {
          debuggerApi.detach();
        } catch (e) {
          // ignore
        }
      }
    }
  }

  private static async getPageFromBrowser(
    browser: Browser,
    window: BrowserWindow,
    identifier: string
  ): Promise<Page | null> {
    const targetId = await ElectronInstanceController.getWindowTargetId(window);
    if (targetId) {
      try {
        // _targetId is not public API, but is the only way to match a puppeteer target to a DevTools target id
        const target = await browser.waitForTarget((t) => (t as any)._targetId === targetId, { timeout: 10_000 });
        const page = await target.page();
        if (page) return page;
      } catch (e) {
        logger.warn('No puppeteer page for the window target', { error: e, targetId });
      }
    }

    // Fallback: mark the current document and look for it
    await window.webContents.executeJavaScript(`window.hbrcWindowId = '${identifier}'`).catch(() => undefined);
    const pages = await browser.pages();
    for (const page of pages) {
      try {
        const windowId = await page.evaluate('window.hbrcWindowId');
        if (windowId === identifier) return page;
      } catch (e) {
        // Page might be closed or not accessible
      }
    }
    return null;
  }

  /**
   * Take the window's page from a new connection to the app's browser and set the instance up on it again.
   * Concurrent calls for one connection (the manager after a reconnect, the health-check job) share one run; a call
   * for a newer connection runs after the current one.
   */
  async reattach(browser: Browser) {
    const current = this.reattachRun;
    if (current?.browser === browser) {
      return current.promise;
    }
    const promise = (current?.promise.catch(() => undefined) ?? Promise.resolve())
      .then(() => this.doReattach(browser))
      .finally(() => {
        if (this.reattachRun?.promise === promise) this.reattachRun = undefined;
      });
    this.reattachRun = { browser, promise };
    return promise;
  }

  private reattachRun?: { browser: Browser; promise: Promise<void> };

  private async doReattach(browser: Browser) {
    if (this.window.isDestroyed()) {
      throw new Error('The instance window is gone');
    }
    if (!browser.connected) {
      throw new Error('The browser connection is gone');
    }
    await this.clearJobs();
    const page = await ElectronInstanceController.getPageFromBrowser(browser, this.window, this.instance.sessionId);
    if (!page) {
      throw new Error('Failed to get page from browser');
    }
    const previous = { page: this.page, appBrowser: this.appBrowser };
    this.appBrowser = browser;
    this.page = page;
    try {
      // Registers the bindings and init scripts on the new connection; the init instructions reload the page
      await this.init();
    } catch (e) {
      this.page = previous.page;
      this.appBrowser = previous.appBrowser;
      throw e;
    }
  }

  async restart() {
    // A page that is gone (its connection dropped) cannot reload: take it again from the app's browser
    if (this.page.isClosed() || this.page.mainFrame().detached) {
      if (!this.appBrowser?.connected) {
        throw new Error('Not connected to the app browser yet');
      }
      return await this.reattach(this.appBrowser);
    }
    return await super.restart();
  }

  async showWindow() {
    if (this.window) {
      if (isDebugging()) {
        this.window.webContents.openDevTools({ mode: 'right' });
      }
      this.window.show();
      await this.postInstanceUpdated({ status: 'Running' });
    }
  }

  async hideWindow() {
    if (this.window) {
      this.window.hide();
    }
  }

  getWindow() {
    return this.window;
  }

  private tryDestroyWindow() {
    try {
      if (!this.window.isDestroyed()) {
        if (this.onCloseCallback) {
          this.window.removeListener('closed', this.onCloseCallback);
        }
        if (this.renderProcessGoneListener) {
          this.window.webContents.removeListener('render-process-gone', this.renderProcessGoneListener);
        }
        this.window.destroy();
      }
    } catch (e) {
      // ignore
    }
  }

  async destroy(): Promise<boolean> {
    await super.destroy();
    this.tryDestroyWindow();
    this.onCloseCallback = undefined;
    this.renderProcessGoneListener = undefined;
    return true;
  }
}
