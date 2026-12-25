export type OnMessageCallback = (data: any) => Promise<void> | void;

export type QueuePushOptions = {
  /** Set to false to drop the message when its processing fails, instead of trying it again later */
  retry?: boolean;
};

export interface Queue {
  start(): Promise<void>;
  onMessage(cb: OnMessageCallback): void;
  pop(): Promise<any>;
  push(data: any, options?: QueuePushOptions): Promise<void>;
  clear(): Promise<void>;
}
