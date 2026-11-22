import type { Logging } from "homebridge";

import { WS_URL } from "./constants";

/** The part of the WHATWG WebSocket API that the listener uses. */
export type PushSocket = {
  addEventListener(type: "open" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { readonly code: number }) => void): void;
  close(code?: number, reason?: string): void;
};

export type PushListenerOptions = {
  log: Logging;
  /** Returns a fresh WebSocket credential for each connection attempt. */
  getHash: () => Promise<string>;
  /** Called with the id of a unit that the server reports as changed. */
  onUnitChanged: (unitId: string) => void;
  /** Defaults to WS_URL. */
  url?: string;
  /** Defaults to the built-in WebSocket. */
  createSocket?: (url: string) => PushSocket;
  /** Returns a number in [0, 1) for reconnect jitter. Defaults to Math.random. */
  random?: () => number;
};

export const MAX_FRAME_BYTES = 64 * 1024;
const INITIAL_RECONNECT_DELAY_MS = 5_000;
const MAX_RECONNECT_DELAY_MS = 300_000;
const RECONNECT_JITTER = 0.2;
const STABLE_SESSION_MS = 60_000;
// The server ends every session after about 2 hours. A session that outlives that is presumed
// dead (for example after a router restart dropped the connection silently), because the
// WHATWG API cannot send pings to find out.
export const MAX_SESSION_MS = 135 * 60_000;

const UNIT_MESSAGE_TYPES = new Set([
  "unitStateChanged",
  "unitCommunicationLost",
  "unitCommunicationRestored",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Returns the unit ids that a push frame reports as changed, or an error text
 * when the frame is not a JSON array. Unknown or malformed messages are skipped.
 */
const parseChangedUnitIds = (frame: string): string[] | { error: string } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame);
  } catch {
    return { error: "frame is not valid JSON" };
  }

  if (!Array.isArray(parsed)) {
    return { error: "frame is not a JSON array" };
  }

  const unitIds: string[] = [];
  for (const message of parsed) {
    if (!isRecord(message) || typeof message.messageType !== "string") {
      continue;
    }
    if (!UNIT_MESSAGE_TYPES.has(message.messageType)) {
      continue;
    }

    // The server sends both "Data" and "data".
    const data = message.Data ?? message.data;
    if (isRecord(data) && typeof data.id === "string" && data.id !== "") {
      unitIds.push(data.id);
    }
  }

  return unitIds;
};

/**
 * Listens for MELCloud Home change notifications and reports changed units.
 * The listener reconnects until stop() is called and never throws to the caller.
 */
export class PushListener {
  private running = false;
  /** Increases on every start() and stop() so that late callbacks from an old run are ignored. */
  private generation = 0;
  private socket: PushSocket | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private sessionTimer: NodeJS.Timeout | undefined;
  private openedAt: number | undefined;
  private failedAttempts = 0;
  /** The last connection state logged at info level; undefined until the first transition. */
  private announcedConnected: boolean | undefined;

  constructor(private readonly options: PushListenerOptions) {}

  start(): void {
    if (this.running) {
      return;
    }

    this.running = true;
    this.generation += 1;
    this.options.log.debug("MELCloud Home push listener starting.");
    void this.connect(this.generation);
  }

  stop(): void {
    if (!this.running) {
      return;
    }

    this.running = false;
    this.generation += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    clearTimeout(this.sessionTimer);
    this.sessionTimer = undefined;

    const socket = this.socket;
    this.socket = undefined;
    this.openedAt = undefined;
    this.failedAttempts = 0;
    this.announcedConnected = undefined;
    this.closeQuietly(socket);
    this.options.log.debug("MELCloud Home push listener stopped.");
  }

  private async connect(generation: number): Promise<void> {
    let hash: string;
    try {
      hash = await this.options.getHash();
    } catch (error: unknown) {
      if (generation !== this.generation) {
        return;
      }
      this.handleDisconnected(`could not get the push credential: ${describeError(error)}`);
      return;
    }

    if (generation !== this.generation) {
      return;
    }

    const url = `${this.options.url ?? WS_URL}/?hash=${encodeURIComponent(hash)}`;
    let socket: PushSocket;
    try {
      socket = (this.options.createSocket ?? ((socketUrl) => new WebSocket(socketUrl)))(url);
    } catch (error: unknown) {
      this.handleDisconnected(`could not create the socket: ${describeError(error)}`);
      return;
    }

    this.socket = socket;
    socket.addEventListener("open", () => {
      if (this.socket === socket) {
        this.handleOpen(socket);
      }
    });
    socket.addEventListener("message", (event) => {
      if (this.socket === socket) {
        this.handleFrame(event.data);
      }
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) {
        this.socket = undefined;
        this.closeQuietly(socket);
        this.handleDisconnected("socket error");
      }
    });
    socket.addEventListener("close", (event) => {
      if (this.socket === socket) {
        this.socket = undefined;
        this.handleDisconnected(`socket closed with code ${event.code}`);
      }
    });
  }

  private handleOpen(socket: PushSocket): void {
    this.openedAt = Date.now();
    this.sessionTimer = setTimeout(() => {
      this.sessionTimer = undefined;
      if (this.socket === socket) {
        this.socket = undefined;
        this.closeQuietly(socket);
        this.handleDisconnected("session outlived the server's 2 hour limit");
      }
    }, MAX_SESSION_MS);
    if (this.announcedConnected !== true) {
      this.options.log.info("MELCloud Home push connected.");
      this.announcedConnected = true;
    }
    this.options.log.debug("MELCloud Home push socket open.");
  }

  private handleFrame(data: unknown): void {
    if (typeof data !== "string") {
      this.options.log.debug("Ignored a MELCloud Home push frame that is not text.");
      return;
    }
    if (Buffer.byteLength(data, "utf8") > MAX_FRAME_BYTES) {
      this.options.log.debug(
        `Ignored a MELCloud Home push frame larger than ${MAX_FRAME_BYTES} bytes.`,
      );
      return;
    }

    const result = parseChangedUnitIds(data);
    if (!Array.isArray(result)) {
      this.options.log.debug(`Ignored a MELCloud Home push frame: ${result.error}.`);
      return;
    }
    if (result.length === 0) {
      this.options.log.debug("MELCloud Home push frame reported no unit changes.");
      return;
    }

    for (const unitId of result) {
      try {
        this.options.onUnitChanged(unitId);
      } catch (error: unknown) {
        this.options.log.warn(
          `MELCloud Home push change handler failed for unit ${unitId}: ${describeError(error)}`,
        );
      }
    }
  }

  /** Records the end of a connection attempt or session and schedules the next attempt. */
  private handleDisconnected(reason: string): void {
    clearTimeout(this.sessionTimer);
    this.sessionTimer = undefined;

    // Only a session that stayed open long enough proves the server accepts us again;
    // short sessions keep growing the delay so a flapping server is not hammered.
    if (this.openedAt !== undefined && Date.now() - this.openedAt >= STABLE_SESSION_MS) {
      this.failedAttempts = 0;
    }
    this.openedAt = undefined;

    const delay = this.nextReconnectDelay();
    this.failedAttempts += 1;

    if (this.announcedConnected !== false) {
      this.options.log.info(
        this.announcedConnected === true
          ? "MELCloud Home push disconnected; reconnecting."
          : "MELCloud Home push is not connected yet; retrying.",
      );
      this.announcedConnected = false;
    }
    this.options.log.debug(
      `MELCloud Home push ${reason}; next attempt in ${Math.round(delay / 1000)} s.`,
    );

    const generation = this.generation;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (generation === this.generation) {
        void this.connect(generation);
      }
    }, delay);
  }

  private nextReconnectDelay(): number {
    const base = Math.min(
      INITIAL_RECONNECT_DELAY_MS * 2 ** this.failedAttempts,
      MAX_RECONNECT_DELAY_MS,
    );
    const random = (this.options.random ?? Math.random)();
    return Math.round(base * (1 + (random * 2 - 1) * RECONNECT_JITTER));
  }

  private closeQuietly(socket: PushSocket | undefined): void {
    try {
      socket?.close();
    } catch (error: unknown) {
      this.options.log.debug(`Closing the MELCloud Home push socket failed: ${describeError(error)}`);
    }
  }
}
