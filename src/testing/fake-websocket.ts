import type { PushSocket } from "../client/push";

type EventType = "open" | "error" | "message" | "close";
type FakeEvent = { readonly data: unknown; readonly code: number };
type Listener = { type: EventType; handle: (event: FakeEvent) => void };

/**
 * A WebSocket stand-in that the test drives by hand. Like the WHATWG API,
 * close() and fail() fire "close" once, and nothing fires after that.
 */
export class FakeWebSocket implements PushSocket {
  closeCalls = 0;
  private closed = false;
  private readonly listeners: Listener[] = [];

  constructor(readonly url: string) {}

  addEventListener(type: "open" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { readonly code: number }) => void): void;
  addEventListener(type: EventType, handle: (event: FakeEvent) => void): void {
    this.listeners.push({ type, handle });
  }

  close(): void {
    this.closeCalls += 1;
    this.serverClose(1000);
  }

  /** Server accepts the handshake. */
  open(): void {
    this.emit("open", {});
  }

  /** Server sends a text or binary frame. */
  receive(data: unknown): void {
    this.emit("message", { data });
  }

  /** Server closes the connection, for example after its 2 hour limit. */
  serverClose(code: number): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.emit("close", { code });
  }

  /** The connection fails: "error" fires, then "close" with code 1006. */
  fail(): void {
    if (this.closed) {
      return;
    }
    this.emit("error", {});
    this.serverClose(1006);
  }

  private emit(type: EventType, event: Partial<FakeEvent>): void {
    for (const listener of this.listeners.filter((entry) => entry.type === type)) {
      listener.handle({ data: event.data, code: event.code ?? 0 });
    }
  }
}

/** Creates sockets for a PushListener and records each one. */
export const createFakeSocketFactory = (): {
  sockets: FakeWebSocket[];
  createSocket: (url: string) => FakeWebSocket;
} => {
  const sockets: FakeWebSocket[] = [];
  return {
    sockets,
    createSocket: (url) => {
      const socket = new FakeWebSocket(url);
      sockets.push(socket);
      return socket;
    },
  };
};
