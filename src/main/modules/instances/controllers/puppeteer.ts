import { BaseBrowserInstanceController, InstanceCloseReason } from './base';
import puppeteer, { Browser, BrowserContext, Page } from 'puppeteer-core';
import { executablePath } from 'puppeteer';
import { BrowserInstance, BrowserInstanceInstruction, IntervalJobConfig, JobState } from '@shared/types';
import { createLogger, Logger } from '@main/logging';
import { TransporterMessaging } from '@main/modules/transporters';
import { ClientEvents } from '@main/modules/events';
import { getDataPath, getLatestUserAgent } from '@main/utils';
import { randomString } from '@shared/utils/random';

export abstract class BasePuppeteerInstanceController extends BaseBrowserInstanceController {
  public static readonly PageLoadTimeout = 300_000;
  public static readonly BrowserExitTimeout = 5_000;

  protected logger: Logger;
  protected browser?: Browser | BrowserContext;
  protected activeJobs: Map<string, JobState> = new Map();
  protected supportedEvalCommands: Set<string> = new Set(['addJob', 'browserEvalOnNewDocument']);
  protected newDocumentScriptIds: string[] = [];
  private closeListenersDisposer?: () => void;

  protected constructor(
    instance: BrowserInstance,
    transporterMessaging: TransporterMessaging,
    events: ClientEvents,
    protected page: Page,
    browser?: Browser | BrowserContext
  ) {
    super(instance, transporterMessaging, events);
    this.logger = createLogger('puppeteerInstanceController');
    this.browser = browser;
  }

  async restart() {
    await this.clearJobs();
    await this.removeNewDocumentScripts();
    await this.page.reload();
    await this.executeInitInstructions();
  }

  private async executeInitInstructions() {
    if (this.instance.initInstructions) {
      try {
        await this.executeInstructions(this.instance.initInstructions);
      } catch (e) {
        console.error(e);
        this.logger.error('Error executing init instructions', {
          error: e,
          instructions: this.instance.initInstructions,
          sessionId: this.instance.sessionId,
        });
      }
    }
  }

  async init(): Promise<void> {
    // init always runs on a fresh page, so ids registered on a previous page no longer apply
    this.newDocumentScriptIds = [];
    await this.page.exposeFunction('bicPostMessage', this.postMessage.bind(this));
    await this.page.exposeFunction('bicPostInstanceMessage', this.postInstanceMessage.bind(this));
    await this.executeInitInstructions();
  }

  async executeInstructions(instructions: BrowserInstanceInstruction[]): Promise<any[]> {
    const results = [];
    for (const instruction of instructions) {
      const r = await this.executeInstruction(instruction);
      results.push(r);
    }
    return results;
  }

  async executeInstruction(instruction: BrowserInstanceInstruction): Promise<any> {
    const { command, pageCommand, evalCommand, args } = instruction;
    if (command == 'page' && pageCommand) {
      const func = this.page[pageCommand];
      if (!func) {
        throw new Error(`page command ${pageCommand} not found`);
      }
      return await func.bind(this.page)(...args);
    } else if (command === 'browserEval') {
      return await this.browserEval.apply(this, args);
    } else if (command === 'eval' && evalCommand) {
      if (!this.supportedEvalCommands.has(evalCommand)) {
        throw new Error(`eval command ${evalCommand} is not supported`);
      }
      const func = this[evalCommand];
      if (!func || typeof func !== 'function') {
        throw new Error(`eval command ${evalCommand} not found`);
      }
      return await func.apply(this, args);
    } else {
      throw new Error(`command ${command} invalid`);
    }
  }

  browserEval(code: string): Promise<any> {
    return this.page.evaluate(code);
  }

  /**
   * Register code to run on every new document, before any of the page's own scripts.
   * Does not run on the current document, so register it before navigating/reloading.
   */
  async browserEvalOnNewDocument(code: string): Promise<string> {
    const { identifier } = await this.page.evaluateOnNewDocument(code);
    this.newDocumentScriptIds.push(identifier);
    return identifier;
  }

  protected async removeNewDocumentScripts() {
    const ids = this.newDocumentScriptIds;
    this.newDocumentScriptIds = [];
    for (const id of ids) {
      try {
        await this.page.removeScriptToEvaluateOnNewDocument(id);
      } catch (e) {
        this.logger.warn('Error removing new document script', { error: e, sessionId: this.instance.sessionId });
      }
    }
  }

  async addJob(config: IntervalJobConfig) {
    const jobState: JobState = {
      ...config,
      timeoutSeconds: config.timeoutSeconds || 10,
      failureThreshold: config.failureThreshold || 3,
      onFail: config.onFail || 'ignore',
      failures: 0,
      isRunning: true,
      timer: null,
    };

    this.activeJobs.set(config.id, jobState);

    const runJob = async () => {
      if (!jobState.isRunning || !this.activeJobs.has(config.id)) return;

      try {
        const startTime = Date.now();
        let result: any;
        for (const instr of jobState.instructions) {
          result = await this.executeInstruction(instr as BrowserInstanceInstruction);
        }

        const executionTime = Date.now() - startTime;
        const isTimeout = executionTime > jobState.timeoutSeconds! * 1000;

        if (result && !isTimeout) {
          jobState.failures = 0;
        } else {
          jobState.failures++;
        }
      } catch (error) {
        this.logger.error(`Job [${config.id}] failed with error:`, error);
        jobState.failures++;
      }

      if (jobState.failures >= jobState.failureThreshold!) {
        this.logger.warn(`Job [${config.id}] reached failure threshold! Action: ${jobState.onFail}`);
        // Called from a timer: an error here would be an unhandled rejection
        if (jobState.onFail === 'restart') {
          return this.restart().catch((e) =>
            this.logger.error(`Job [${config.id}] could not restart the instance`, { error: e, sessionId: this.instance.sessionId })
          );
        } else if (jobState.onFail === 'stop') {
          return this.closeWindow().catch((e) =>
            this.logger.error(`Job [${config.id}] could not stop the instance`, { error: e, sessionId: this.instance.sessionId })
          );
        }
      }

      if (jobState.isRunning) {
        jobState.timer = setTimeout(runJob, jobState.intervalSeconds * 1000);
      }
    };

    jobState.timer = setTimeout(runJob, jobState.intervalSeconds * 1000);
  }

  async clearJobs() {
    this.activeJobs.forEach((job) => {
      job.isRunning = false;
      if (job.timer) clearTimeout(job.timer);
    });
    this.activeJobs.clear();
  }

  /**
   * Call onClose when the browser or page goes away on its own.
   * closeWindow detaches these first, so closing them ourselves does not stop the instance.
   */
  protected watchClose(
    browser: Browser,
    page: Page,
    headless: boolean,
    onClose?: (reason: InstanceCloseReason) => void
  ) {
    this.unwatchClose();
    if (!onClose) return;
    let isWatching = true;
    const report = (reason: InstanceCloseReason) => {
      if (!isWatching) return;
      this.unwatchClose();
      onClose(reason);
    };
    // When the user closes the window or quits the browser, the page closes first. A browser that crashes or is killed
    // only disconnects
    const onPageClose = () => report('closed');
    const onDisconnected = async () => report(await this.getDisconnectReason(browser, headless));
    browser.on('disconnected', onDisconnected);
    page.on('close', onPageClose);
    this.closeListenersDisposer = () => {
      isWatching = false;
      browser.off('disconnected', onDisconnected);
      page.off('close', onPageClose);
    };
  }

  private async getDisconnectReason(browser: Browser, headless: boolean): Promise<InstanceCloseReason> {
    const browserProcess = browser.process();
    if (!browserProcess) return 'crashed';
    const hasExited = () => browserProcess.exitCode !== null || browserProcess.signalCode !== null;
    if (!hasExited()) {
      // The connection drops just before the process ends
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, BasePuppeteerInstanceController.BrowserExitTimeout);
        browserProcess.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (!hasExited()) {
      // Cannot be used any more, and would keep the profile folder locked
      browserProcess.kill('SIGKILL');
      return 'crashed';
    }
    // A headless browser has no window the user could close
    return !headless && browserProcess.exitCode === 0 ? 'closed' : 'crashed';
  }

  /** init() only logs the errors of the init instructions, so it does not fail when the browser is gone meanwhile */
  protected assertBrowserConnected(browser: Browser) {
    if (!browser.connected) {
      throw new Error('The browser closed while the instance was opening');
    }
  }

  protected unwatchClose() {
    this.closeListenersDisposer?.();
    this.closeListenersDisposer = undefined;
  }

  async closeWindow() {
    this.unwatchClose();
    await this.clearJobs();
    if (this.browser) {
      await this.postInstanceUpdated({ status: 'Stopping' });
      this.logger.debug('Closing browser', { sessionId: this.instance.sessionId });
      try {
        await this.browser.close();
      } catch (e) {
        this.logger.error('Error closing browser', { error: e, sessionId: this.instance.sessionId });
      }
    }
  }

  async destroy(): Promise<boolean> {
    await this.closeWindow();
    return false; // Keep controller after destroy
  }
}

export class PuppeteerInstanceController extends BasePuppeteerInstanceController {
  private readonly _onClose: (reason: InstanceCloseReason) => void;

  constructor(
    instance: BrowserInstance,
    transporterMessaging: TransporterMessaging,
    events: ClientEvents,
    page: Page,
    browser?: Browser,
    private options?: {
      identifier?: string;
      userAgent?: string;
      onClose?: (reason: InstanceCloseReason) => void;
    }
  ) {
    super(instance, transporterMessaging, events, page, browser);
    this._onClose = options?.onClose;
  }

  static async launchBrowser(
    headless: boolean,
    userAgent?: string | undefined,
    dataDir?: string
  ): Promise<{ browser: Browser; page: Page }> {
    const args = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-web-security',
      '--disable-features=IsolateOrigins,site-per-process',
    ];
    if (dataDir) {
      args.push(`--user-data-dir=${dataDir}`);
    }

    const browser = await puppeteer.launch({
      headless,
      executablePath: process.env.CHROME_PATH ?? executablePath('chrome'),
      args,
      defaultViewport: null,
      // Puppeteer's own handlers would take these signals over from Electron, which quits the app on them: on
      // SIGTERM they only close this browser, and the app keeps running. The browser is still killed when the
      // app exits
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });

    const pages = await browser.pages();
    const page = pages[0] || (await browser.newPage());

    if (userAgent) {
      await page.setUserAgent(userAgent);
    }

    return { browser, page };
  }

  static async createBrowser(
    headless: boolean,
    identifier: string,
    userAgent: string | undefined,
    url: string
  ): Promise<{ browser: Browser; page: Page }> {
    const dataDir = getDataPath('puppeteer_data', identifier);

    const { browser, page } = await this.launchBrowser(headless, userAgent, dataDir);

    try {
      await page.evaluateOnNewDocument((id: string) => {
        (window as any).hbrcWindowId = id;
      }, identifier);

      await page.goto(url, { waitUntil: 'networkidle2', timeout: BasePuppeteerInstanceController.PageLoadTimeout });
    } catch (e) {
      await browser.close().catch(console.error);
      throw e;
    }

    return { browser, page };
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
  ): Promise<PuppeteerInstanceController> {
    const { show, identifier = instance.sessionId || randomString(30), onClose } = options || {};
    const headless = !show;
    const userAgent = instance.userAgent || getLatestUserAgent('windows', 'chrome');

    const opts = { identifier, userAgent, onClose };
    const { browser, page } = await this.createBrowser(headless, opts.identifier, opts.userAgent, instance.url);

    instance.sessionId = identifier;
    const controller = new PuppeteerInstanceController(
      instance,
      transporterMessaging,
      clientEvents,
      page,
      browser,
      opts
    );
    controller.watchClose(browser, page, headless, onClose);
    await controller.postInstanceUpdated({ headless });
    return controller;
  }

  private async switchToHeadless(headless: boolean) {
    await this.postInstanceUpdated({ status: 'Starting', headless });
    try {
      const { browser, page } = await PuppeteerInstanceController.createBrowser(
        headless,
        this.options.identifier,
        this.options.userAgent,
        this.instance.url
      );
      this.browser = browser;
      this.page = page;
      this.watchClose(browser, page, headless, this._onClose);
      await this.init();
      this.assertBrowserConnected(browser);
      await this.postInstanceUpdated({ status: 'Running' });
    } catch (e) {
      await this.closeWindow();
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
}
