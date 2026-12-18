import axios, { AxiosInstance } from 'axios';
import { BaseTransporter, BaseTransporterOptions } from './base';

const DEFAULT_TIMEOUT_SECONDS = 30;

export type HttpTransporterOptions = {
  puller?: {
    url: string;
    params?: Record<string, string>;
    headers?: Record<string, string>;
    intervalSeconds: number;
  };
  pusher?: {
    url: string;
    params?: Record<string, string>;
    headers?: Record<string, string>;
  };
  // Time limit of each request, in seconds. Without one, a request that never gets an answer holds up every
  // message queued after it
  timeoutSeconds?: number;
} & BaseTransporterOptions;

export class HttpTransporter extends BaseTransporter {
  private puller: AxiosInstance;
  private pusher: AxiosInstance;
  private interVal = undefined;
  constructor(
    protected name: string,
    protected readonly options: HttpTransporterOptions
  ) {
    super(name, options);
    const timeout = this.getTimeoutSeconds() * 1000;
    if (options.puller) {
      this.puller = axios.create({
        baseURL: options.puller.url,
        params: options.puller.params,
        headers: options.puller.headers,
        timeout,
      });
    }
    if (options.pusher) {
      this.pusher = axios.create({
        baseURL: options.pusher.url,
        params: options.pusher.params,
        headers: options.pusher.headers,
        timeout,
      });
    }
  }

  private getTimeoutSeconds(): number {
    const { timeoutSeconds } = this.options;
    if (timeoutSeconds === undefined) {
      return DEFAULT_TIMEOUT_SECONDS;
    }
    if (typeof timeoutSeconds !== 'number' || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      this.logger.warn('invalid timeoutSeconds, using the default', {
        timeoutSeconds,
        default: DEFAULT_TIMEOUT_SECONDS,
      });
      return DEFAULT_TIMEOUT_SECONDS;
    }
    return timeoutSeconds;
  }

  protected _disconnect(): void {
    if (this.interVal) {
      clearInterval(this.interVal);
      this.interVal = undefined;
    }
  }

  protected _connect(): void {
    if (!this.options.puller) {
      return;
    }
    const { intervalSeconds } = this.options.puller;
    this.interVal = setInterval(async () => {
      try {
        const res = await this.puller.get('');
        if (this.onReceiveCallback) {
          this.onReceiveCallback(res.data);
        }
      } catch (e) {
        this.logger.error('receive message failed', { error: e.toString() });
      }
    }, intervalSeconds * 1000);
    this.onConnectedCallback && this.onConnectedCallback();
  }

  async _send(data: any) {
    if (!this.pusher) {
      this.logger.warn('pusher not defined so that ignore message', { data });
      return;
    }
    try {
      const resp = await this.pusher.post('', data);
      if (resp.status >= 400) {
        throw new Error(`message send failed: Status[${resp.status}] - StatusText[${resp.statusText}] - ${resp.data}`);
      }
      this.logger.debug('send message success', { data });
    } catch (e) {
      this.logger.error('send message failed', { data, error: e.toString() });
      throw e;
    }
  }
}
