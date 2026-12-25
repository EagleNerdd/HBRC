export type OnMessageCallback = (data: any) => Promise<void> | void;

export type QueuePushOptions = {
  /** Set to false to drop the message when its processing fails, instead of trying it again later */
  retry?: boolean;
  /**
   * Drop the message when its processing has not started this many seconds after the push, for example because the
   * queue was stopped or the app closed meanwhile. Without it, or when it is not a positive number, a message never
   * expires
   */
  ttlSeconds?: number;
};

export interface Queue {
  start(): Promise<void>;
  onMessage(cb: OnMessageCallback): void;
  pop(): Promise<any>;
  push(data: any, options?: QueuePushOptions): Promise<void>;
  clear(): Promise<void>;
}
