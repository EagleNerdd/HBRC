import { FSDB } from 'file-system-db';
import { AppError, InvalidError, NotFoundError } from '@shared/errors';
import { BrowserInstanceController } from './controllers';
import { Browser } from 'puppeteer-core';
import { BrowserInstance, BrowserInstanceStatus, BrowserInstanceType } from '@shared/types';
import { IncomingTransportMessage, OutgoingTransportMessage } from '@shared/types/message';
import { createLogger, Logger } from '@main/logging';
import { ClientEvents } from '../events';
import { TransporterMessaging } from '../transporters';
import { getDataPath } from '@main/utils';
import { ENVIRONMENT } from '@shared/constants';
import { createInstanceController } from './controllers/factory';

class BrowserInstanceManager {
  private db: FSDB;
  private channelControllerMap = new Map<string, BrowserInstanceController>();
  private instanceRuntimeStateMap = new Map<
    string,
    {
      status?: BrowserInstanceStatus;
      headless?: boolean;
    }
  >();
  private logger: Logger;
  private browser?: Browser;

  constructor(
    private readonly transporterMessaging: TransporterMessaging,
    private readonly clientEvents: ClientEvents
  ) {
    this.logger = createLogger('browserInstanceManager');
  }

  async init(browser: Browser) {
    this.browser = browser;
    const dbFileName = ENVIRONMENT.IS_LOCAL ? 'instances.local.json' : 'instances.json';
    const dbPath = getDataPath(dbFileName);
    this.logger.debug('init', { dbPath });
    this.db = new FSDB(dbPath, true);
    this.clientEvents.onInstanceUpdated.listen(({ sessionId, updated }) => {
      let data = this.instanceRuntimeStateMap.get(sessionId) ?? {};
      if (updated.status) {
        data = { ...data, status: updated.status };
      }
      if (typeof updated.headless !== 'undefined') {
        data = { ...data, headless: updated.headless };
      }
      this.logger.debug('onInstanceUpdated', { updated, data });
      this.instanceRuntimeStateMap.set(sessionId, data);
    });
    this.transporterMessaging.onMessageReceived(this.processTransportMessage.bind(this));
  }

  private async processTransportMessage(data: IncomingTransportMessage) {
    this.logger.debug('processTransportMessage', { data });
    try {
      await this.processMessage(data);
    } catch (e: any) {
      const isClientError = e instanceof AppError && (e.httpStatusCode ?? 500) < 500;
      if (isClientError) {
        this.logger.warn('processTransportMessage', { data, err: e.message });
      } else {
        throw e;
      }
    }
  }

  async processMessage(data: IncomingTransportMessage): Promise<any> {
    if (data.controlInstance) {
      const { sessionId, instructions } = data.controlInstance;
      const controller = this.getController(sessionId);
      if (!controller) {
        throw new NotFoundError(`Controller not found for session: ${sessionId}`);
      }
      return await controller.executeInstructions(instructions);
    } else if (data.manageInstance) {
      return await this.handleManageInstanceMessage(data.manageInstance);
    } else {
      throw new InvalidError('Invalid IncomingTransportMessage');
    }
  }

  private async handleManageInstanceMessage(data: IncomingTransportMessage['manageInstance']) {
    this.logger.debug('handleManageInstanceMessage', { data });
    const { action, payload } = data;
    if (action == 'updateInstance') {
      const { sessionId } = payload || {};
      if (!sessionId) {
        throw new InvalidError('sessionId is required');
      }
      const bi = await this.getInstance(sessionId);
      if (!bi) {
        throw new NotFoundError(`Instance not found: ${sessionId}`);
      }
      if (!payload || !Object.keys(payload)) {
        return data;
      }
      await this.updateInstance(sessionId, payload);
      return data;
    }
  }

  private finalizeInstanceData(bi: BrowserInstance) {
    if (!bi) {
      return bi;
    }
    const data = this.instanceRuntimeStateMap.get(bi.sessionId);
    bi.status = data?.status || 'Stopped';
    bi.headless = data?.headless;
    return bi;
  }

  /**
   * Use a new connection to the app's browser: pages of the old one are gone, so instances that run in the app's
   * windows move to it, and an instance that cannot is stopped rather than left running on a dead page.
   */
  async setBrowser(browser: Browser) {
    this.browser = browser;
    // A newer connection (this one dropped too) has its own run: leave the instances to it
    const isCurrent = () => this.browser === browser && browser.connected;
    // The loop can take minutes (each move reloads a page): an instance stopped, or stopped and started again, in
    // the meantime is no longer this controller and must be left alone
    const isLive = (sessionId: string, controller: BrowserInstanceController) =>
      this.channelControllerMap.get(sessionId) === controller;
    for (const [sessionId, controller] of Array.from(this.channelControllerMap.entries())) {
      if (!controller.reattach) continue;
      if (!isCurrent()) return;
      if (!isLive(sessionId, controller)) continue;
      try {
        await controller.reattach(browser);
        this.logger.info('Instance moved to the new browser connection', { sessionId });
      } catch (e) {
        if (!isCurrent()) return;
        if (!isLive(sessionId, controller)) continue;
        this.logger.error('Instance could not move to the new browser connection, stopping it', { sessionId, error: e });
        await this.stopInstance(sessionId).catch((err) => this.logger.error('stopInstance', { sessionId, err }));
      }
    }
  }

  async getInstances() {
    return this.db.getAll().map((e) => {
      return this.finalizeInstanceData(e.value);
    });
  }

  async getRunningInstanceSessionIdSet() {
    return new Set(this.channelControllerMap.keys());
  }

  async getInstance(sessionId: string) {
    const instance = this.db.get(sessionId);
    return this.finalizeInstanceData(instance);
  }

  async startInstance(sessionId: string) {
    const instance = await this.getInstance(sessionId);
    if (!instance) {
      throw new Error(`Instance not found: ${sessionId}`);
    }
    await this.loadInstanceWindowPage(instance);
  }

  async startAllInstances() {
    const instances = await this.getInstances();
    for (const instance of instances) {
      await this.loadInstanceWindowPage(instance);
    }
  }

  async stopAllInstances() {
    const instances = await this.getInstances();
    for (const instance of instances) {
      await this.stopInstance(instance.sessionId);
    }
  }

  private emitInstanceUpdatedEvent(sessionId: string, updated: Partial<BrowserInstance>) {
    this.clientEvents.onInstanceUpdated.emit({ sessionId, updated });
  }

  async stopInstance(sessionId: string) {
    this.emitInstanceUpdatedEvent(sessionId, { status: 'Stopping' });
    const controller = this.getController(sessionId);
    if (controller) {
      const isCleared = await controller.destroy();
      this.logger.debug('Instance controller destroyed', { sessionId, isCleared });
      if (isCleared) {
        this.channelControllerMap.delete(sessionId);
        this.logger.debug('Instance controller cleared', { sessionId });
      }
    }
    this.emitInstanceUpdatedEvent(sessionId, { status: 'Stopped' });
  }

  async addInstance(name: string, url: string, type: BrowserInstanceType) {
    const bi: BrowserInstance = {
      name,
      sessionId: '',
      url,
      type,
    };
    await this.createInstanceController(bi, { show: true, hideOnClose: true });
    this.saveInstance(bi);
    await this.pushMessageToTransporter('addInstance', { instance: bi });
  }

  async removeInstance(sessionId: string) {
    this.db.delete(sessionId);
    await this.pushMessageToTransporter('removeInstance', { instance: { sessionId } });
  }

  private async pushMessageToTransporter(action: OutgoingTransportMessage['instanceManager']['action'], payload: any) {
    const msg: OutgoingTransportMessage = {
      instanceManager: {
        action,
        payload,
      },
    };
    this.transporterMessaging.sendMessage(msg, { transporter: 'default' });
  }

  async pushListInstanceMessage() {
    await this.pushMessageToTransporter('listInstance', {
      instances: await this.getInstances(),
    });
  }

  async showInstanceWindow(sessionId: string) {
    const controller = this.getController(sessionId);
    if (controller?.showWindow) {
      await controller.showWindow();
    }
  }

  async hideInstanceWindow(sessionId: string) {
    const controller = this.getController(sessionId);
    if (controller?.hideWindow) {
      await controller.hideWindow();
    }
  }

  private async loadInstanceWindowPage(bi: BrowserInstance) {
    this.emitInstanceUpdatedEvent(bi.sessionId, { status: 'Starting' });
    if (!this.channelControllerMap.has(bi.sessionId)) {
      this.logger.debug('Creating new instance controller', { sessionId: bi.sessionId });
      await this.createInstanceController(bi, {
        show: false,
        hideOnClose: true,
        identifier: bi.sessionId,
      });
    } else {
      this.logger.debug('Instance controller already exists', { sessionId: bi.sessionId });
      const instance = this.channelControllerMap.get(bi.sessionId);
      await instance.showWindow();
    }
    this.logger.debug('loadInstanceWindowPage', bi);
  }

  private async createInstanceController(
    bi: BrowserInstance,
    options?: {
      show?: boolean;
      hideOnClose?: boolean;
      identifier?: string;
    }
  ) {
    if (!this.browser) {
      throw new Error('Browser not initialized');
    }
    const onClose = () => this.stopInstance(bi.sessionId);
    const controller = await createInstanceController(this.browser, bi, this.transporterMessaging, this.clientEvents, {
      ...options,
      onClose,
    });
    this.channelControllerMap.set(bi.sessionId, controller);
    await controller.init();
    this.emitInstanceUpdatedEvent(bi.sessionId, { status: 'Running' });
    return controller;
  }

  private saveInstance(bi: BrowserInstance) {
    this.db.set(bi.sessionId, bi);
  }

  async updateInstance(
    sessionId: string,
    bi: Partial<Pick<BrowserInstance, 'name' | 'initInstructions' | 'attributePresets' | 'attributes'>>,
    options?: {
      restart?: boolean;
      notifyToTransporter?: boolean;
      notifyToRenderer?: boolean;
    }
  ) {
    const { restart = true, notifyToTransporter = false, notifyToRenderer = false } = options || {};
    const i = await this.getInstance(sessionId);
    if (!i) {
      throw new NotFoundError(`Instance not found: ${sessionId}`);
    }
    const newInstanceData = { ...i, ...bi };
    this.saveInstance(newInstanceData);
    const controller = this.getController(sessionId);
    if (controller) {
      await controller.setInstance(newInstanceData);
      if (restart) {
        await controller.restart();
      }
    }
    if (notifyToTransporter) {
      await this.pushMessageToTransporter('updateInstance', { instance: { ...bi, sessionId } });
    }
    if (notifyToRenderer) {
      this.emitInstanceUpdatedEvent(sessionId, bi);
    }
  }

  getController(sessionId: string) {
    return this.channelControllerMap.get(sessionId);
  }

  async callInstanceFunction(sessionId: string, method: string, ...args: any[]) {
    const controller = this.getController(sessionId);
    if (!controller) {
      throw new Error(`Controller not found for session: ${sessionId}`);
    }
    const func = controller[method].bind(controller);
    return await func(...args);
  }
}

export default BrowserInstanceManager;
