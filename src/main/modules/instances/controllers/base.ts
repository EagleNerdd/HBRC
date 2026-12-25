import { BrowserInstance, BrowserInstanceInstruction, BrowserInstanceMessage } from '@shared/types';
import { OutgoingTransportMessage } from '@shared/types/message';
import { SendMessageOptions, TransporterMessaging } from '@main/modules/transporters';
import { ClientEvents } from '@main/modules/events';
import { Browser } from 'puppeteer-core';

/** closed: by the user, or by the page itself. crashed: the browser of the instance is gone without being closed */
export type InstanceCloseReason = 'closed' | 'crashed';

export interface BrowserInstanceController {
  browserEval(code: string): Promise<any>;

  init(): Promise<void>;

  postMessage(data: any): Promise<void>;

  postInstanceMessage(message: BrowserInstanceMessage): Promise<void>;

  executeInstructions(instructions: BrowserInstanceInstruction[]): Promise<any>;

  executeInstruction(instruction: BrowserInstanceInstruction): Promise<any>;

  setInstance(instance: BrowserInstance): Promise<void>;

  restart(): Promise<void>;

  destroy(): Promise<boolean>;

  showWindow?(): Promise<void>;

  hideWindow?(): Promise<void>;

  /**
   * Move the instance to a new connection to the app's browser, for instances whose pages belong to it.
   */
  reattach?(browser: Browser): Promise<void>;
}

export abstract class BaseBrowserInstanceController implements BrowserInstanceController {
  constructor(
    protected instance: BrowserInstance,
    protected readonly transporterMessaging: TransporterMessaging,
    private readonly events: ClientEvents,
  ) {
  }

  async restart() {
  }

  async setInstance(instance: BrowserInstance) {
    this.instance = instance;
  }

  executeInstructions(instructions: BrowserInstanceInstruction[]): Promise<any> {
    throw new Error('Method not implemented.');
  }

  executeInstruction(instruction: BrowserInstanceInstruction): Promise<any> {
    throw new Error('Method not implemented.');
  }

  browserEval(code: string): Promise<any> {
    throw new Error('Method not implemented.');
  }

  async postMessage(data: any, options?: SendMessageOptions) {
    const msg: OutgoingTransportMessage = {
      browserInstance: {
        sessionId: this.instance.sessionId,
        url: this.instance.url,
        action: 'postMessage',
        payload: data,
      },
    };
    await this.transporterMessaging.sendMessage(msg, options);
  }

  async postInstanceMessage(message: BrowserInstanceMessage) {
    this.events.onInstanceMessage.emit({ sessionId: this.instance.sessionId, message });
  }

  async postInstanceUpdated(updated: Partial<BrowserInstance>) {
    this.events.onInstanceUpdated.emit({ sessionId: this.instance.sessionId, updated });
  }

  init(): Promise<void> {
    throw new Error('Method not implemented');
  }

  async destroy(): Promise<boolean> {
    throw new Error('Method not implemented');
  }
}
