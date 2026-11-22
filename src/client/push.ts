import type { Logging } from "homebridge";

export type PushListenerOptions = {
  log: Logging;
  /** Returns a fresh WebSocket credential for each connection attempt. */
  getHash: () => Promise<string>;
  /** Called with the id of a unit that the server reports as changed. */
  onUnitChanged: (unitId: string) => void;
  /** Defaults to WS_URL. */
  url?: string;
  /** Defaults to the built-in WebSocket. */
  createSocket?: (url: string) => WebSocket;
};

/**
 * Listens for MELCloud Home change notifications and reports changed units.
 * Skeleton: the push owner implements connecting, parsing, and reconnecting.
 */
export class PushListener {
  constructor(private readonly options: PushListenerOptions) {}

  start(): void {
    this.options.log.debug("MELCloud Home push listener is not implemented yet.");
  }

  stop(): void {}
}
