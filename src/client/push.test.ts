import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { createFakeSocketFactory } from "../testing/fake-websocket";
import { createTestLog } from "../testing/logging";
import { MAX_FRAME_BYTES, MAX_SESSION_MS, PushListener, type PushListenerOptions } from "./push";

const HASH = "secret+hash/value=";

/** Lets pending promise callbacks run. setImmediate is not mocked by the tests. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const deferred = () => {
  let resolve: (value: string) => void = () => undefined;
  const promise = new Promise<string>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const setup = (t: TestContext, overrides: Partial<PushListenerOptions> = {}) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const { log, entries } = createTestLog();
  const { sockets, createSocket } = createFakeSocketFactory();
  const changed: string[] = [];
  const getHash = t.mock.fn(() => Promise.resolve(HASH));
  const listener = new PushListener({
    log,
    getHash,
    onUnitChanged: (unitId) => changed.push(unitId),
    url: "wss://push.test",
    createSocket,
    random: () => 0.5,
    ...overrides,
  });
  t.after(() => listener.stop());

  const lastSocket = () => {
    const socket = sockets.at(-1);
    assert.ok(socket, "expected a socket");
    return socket;
  };

  return { listener, entries, sockets, lastSocket, changed, getHash };
};

const unitMessage = (messageType: string, data: unknown, dataKey = "Data") =>
  JSON.stringify([{ messageType, [dataKey]: data }]);

test("start() opens one socket with the url-encoded hash, even when called twice", async (t) => {
  const { listener, sockets, getHash } = setup(t);

  listener.start();
  listener.start();
  await flush();

  assert.equal(getHash.mock.callCount(), 1);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0]?.url, `wss://push.test/?hash=${encodeURIComponent(HASH)}`);
});

test("frames report changed unit ids for the unit message types", async (t) => {
  const { listener, lastSocket, changed } = setup(t);
  listener.start();
  await flush();
  const socket = lastSocket();
  socket.open();

  socket.receive(unitMessage("unitStateChanged", { id: "unit-1", settings: [{ name: "Power" }] }));
  socket.receive(unitMessage("unitCommunicationLost", { id: "unit-2" }, "data"));
  socket.receive(unitMessage("unitCommunicationRestored", { id: "unit-3" }));
  socket.receive(
    JSON.stringify([
      { messageType: "unitStateChanged", Data: { id: "unit-4" } },
      { messageType: "unitStateChanged", data: { id: "unit-5" } },
    ]),
  );

  assert.deepEqual(changed, ["unit-1", "unit-2", "unit-3", "unit-4", "unit-5"]);
});

test("other and malformed frames are ignored with a debug log", async (t) => {
  const { listener, lastSocket, changed, entries } = setup(t);
  listener.start();
  await flush();
  const socket = lastSocket();
  socket.open();

  const ignored: unknown[] = [
    unitMessage("somethingElse", { id: "unit-x" }),
    unitMessage("unitStateChanged", { id: 42 }),
    unitMessage("unitStateChanged", { id: "" }),
    unitMessage("unitStateChanged", "unit-x"),
    JSON.stringify([{ Data: { id: "unit-x" } }, null, "text", 7]),
    JSON.stringify({ messageType: "unitStateChanged", Data: { id: "unit-x" } }),
    "not json",
    new Uint8Array([1, 2, 3]),
  ];
  for (const frame of ignored) {
    socket.receive(frame);
  }

  assert.deepEqual(changed, []);
  assert.ok(entries.every((entry) => entry.level !== "warn" && entry.level !== "error"));
  assert.ok(entries.some((entry) => entry.level === "debug" && entry.message.includes("not valid JSON")));
});

test("frames larger than 64 KiB are ignored before parsing", async (t) => {
  const { listener, lastSocket, changed, entries } = setup(t);
  listener.start();
  await flush();
  const socket = lastSocket();
  socket.open();
  const prefix = unitMessage("unitStateChanged", { id: "unit-big" }).slice(0, -1);
  const padded = (bytes: number) => `${prefix}${" ".repeat(bytes - prefix.length - 1)}]`;

  const parse = t.mock.method(JSON, "parse");
  socket.receive(padded(MAX_FRAME_BYTES + 1));
  assert.equal(parse.mock.callCount(), 0);
  assert.deepEqual(changed, []);
  assert.ok(entries.some((entry) => entry.message.includes("larger than")));

  socket.receive(padded(MAX_FRAME_BYTES));
  assert.deepEqual(changed, ["unit-big"]);
});

test("a throwing change handler does not break the listener", async (t) => {
  const changed: string[] = [];
  const { listener, lastSocket, entries, sockets } = setup(t, {
    onUnitChanged: (unitId) => {
      changed.push(unitId);
      if (unitId === "unit-1") {
        throw new Error("handler failed");
      }
    },
  });
  listener.start();
  await flush();
  const socket = lastSocket();
  socket.open();

  socket.receive(
    JSON.stringify([
      { messageType: "unitStateChanged", Data: { id: "unit-1" } },
      { messageType: "unitStateChanged", Data: { id: "unit-2" } },
    ]),
  );
  socket.receive(unitMessage("unitStateChanged", { id: "unit-3" }));

  assert.deepEqual(changed, ["unit-1", "unit-2", "unit-3"]);
  assert.equal(sockets.length, 1);
  assert.ok(entries.some((entry) => entry.level === "warn" && entry.message.includes("handler failed")));
});

test("the listener reconnects after a server close and after an error", async (t) => {
  const { listener, sockets, lastSocket, getHash } = setup(t);
  listener.start();
  await flush();
  lastSocket().open();

  lastSocket().serverClose(1001);
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(sockets.length, 2);
  assert.equal(getHash.mock.callCount(), 2, "each attempt gets a fresh hash");

  lastSocket().fail();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(sockets.length, 3);
});

test("a failed getHash() is retried with backoff that doubles up to 300 s", async (t) => {
  const getHash = t.mock.fn(() => Promise.reject(new Error("lambda unavailable")));
  const { listener, sockets } = setup(t, { getHash });
  listener.start();
  await flush();

  for (const [attempt, delay] of [5, 10, 20, 40, 80, 160, 300, 300].entries()) {
    assert.equal(getHash.mock.callCount(), attempt + 1);
    t.mock.timers.tick(delay * 1000 - 1);
    await flush();
    assert.equal(getHash.mock.callCount(), attempt + 1, `no attempt before ${delay} s`);
    t.mock.timers.tick(1);
    await flush();
  }

  assert.equal(sockets.length, 0);
});

test("reconnect delays have +/-20 % jitter", async (t) => {
  for (const [random, delay] of [
    [0, 4_000],
    [0.999_999, 6_000],
  ] as const) {
    await t.test(`random ${random}`, async (t) => {
      const getHash = t.mock.fn(() => Promise.reject(new Error("lambda unavailable")));
      const { listener } = setup(t, { getHash, random: () => random });
      listener.start();
      await flush();

      t.mock.timers.tick(delay - 1);
      await flush();
      assert.equal(getHash.mock.callCount(), 1);
      t.mock.timers.tick(1);
      await flush();
      assert.equal(getHash.mock.callCount(), 2);
    });
  }
});

test("backoff resets only after a session that stayed open for 60 s", async (t) => {
  const { listener, sockets, lastSocket } = setup(t);
  listener.start();
  await flush();

  const expectNextSocketAfter = async (delay: number) => {
    const count = sockets.length;
    t.mock.timers.tick(delay - 1);
    await flush();
    assert.equal(sockets.length, count, `no socket before ${delay} ms`);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(sockets.length, count + 1, `a socket after ${delay} ms`);
  };

  lastSocket().fail();
  await expectNextSocketAfter(5_000);
  lastSocket().fail();
  await expectNextSocketAfter(10_000);

  lastSocket().open();
  t.mock.timers.tick(59_999);
  lastSocket().serverClose(1006);
  await expectNextSocketAfter(20_000);

  lastSocket().open();
  t.mock.timers.tick(60_000);
  lastSocket().serverClose(1001);
  await expectNextSocketAfter(5_000);
});

test("a session that outlives the server's 2 hour limit is replaced", async (t) => {
  const { listener, sockets, lastSocket } = setup(t);
  listener.start();
  await flush();
  const socket = lastSocket();
  socket.open();

  t.mock.timers.tick(MAX_SESSION_MS - 1);
  await flush();
  assert.equal(socket.closeCalls, 0, "a live session is left alone");

  t.mock.timers.tick(1);
  await flush();
  assert.equal(socket.closeCalls, 1);

  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(sockets.length, 2, "a long session counts as stable, so the backoff restarts at 5 s");
});

test("a server close cancels the session watchdog of the old socket", async (t) => {
  const { listener, sockets, lastSocket } = setup(t);
  listener.start();
  await flush();
  lastSocket().open();
  t.mock.timers.tick(120 * 60_000);
  lastSocket().serverClose(1001);
  t.mock.timers.tick(5_000);
  await flush();
  const second = lastSocket();
  second.open();

  t.mock.timers.tick(MAX_SESSION_MS - 120 * 60_000);
  await flush();

  assert.equal(second.closeCalls, 0);
  assert.equal(sockets.length, 2);
});

test("stop() closes the socket and prevents any later reconnect", async (t) => {
  const { listener, sockets, lastSocket, getHash } = setup(t);
  listener.start();
  await flush();
  const socket = lastSocket();
  socket.open();

  listener.stop();
  t.mock.timers.tick(3_600_000);
  await flush();

  assert.equal(socket.closeCalls, 1);
  assert.equal(sockets.length, 1);
  assert.equal(getHash.mock.callCount(), 1);
});

test("stop() cancels a pending reconnect timer", async (t) => {
  const { listener, sockets, lastSocket, getHash } = setup(t);
  listener.start();
  await flush();
  lastSocket().fail();

  listener.stop();
  t.mock.timers.tick(3_600_000);
  await flush();

  assert.equal(sockets.length, 1);
  assert.equal(getHash.mock.callCount(), 1);
});

test("a hash that resolves after stop() does not open a socket", async (t) => {
  const pending = deferred();
  const { listener, sockets } = setup(t, { getHash: () => pending.promise });
  listener.start();
  await flush();

  listener.stop();
  pending.resolve(HASH);
  await flush();
  t.mock.timers.tick(3_600_000);
  await flush();

  assert.equal(sockets.length, 0);
});

test("a stale hash from before stop() is ignored after a new start()", async (t) => {
  const first = deferred();
  const hashes = [first.promise, Promise.resolve("second-hash")];
  const { listener, sockets } = setup(t, { getHash: () => hashes.shift() ?? Promise.resolve("x") });
  listener.start();
  await flush();
  listener.stop();
  listener.start();
  await flush();

  first.resolve(HASH);
  await flush();

  assert.equal(sockets.length, 1);
  assert.equal(sockets[0]?.url, "wss://push.test/?hash=second-hash");
});

test("failures never throw to the caller and are retried", async (t) => {
  let hashCalls = 0;
  let socketCalls = 0;
  const { listener } = setup(t, {
    getHash: () => {
      hashCalls += 1;
      if (hashCalls === 1) {
        throw new Error("synchronous failure");
      }
      return Promise.resolve(HASH);
    },
    createSocket: () => {
      socketCalls += 1;
      throw new SyntaxError("invalid url");
    },
  });

  assert.doesNotThrow(() => listener.start());
  await flush();
  t.mock.timers.tick(5_000);
  await flush();
  t.mock.timers.tick(10_000);
  await flush();

  assert.equal(hashCalls, 3);
  assert.equal(socketCalls, 2);
  assert.doesNotThrow(() => listener.stop());
});

test("connection transitions log once at info and never include the hash", async (t) => {
  const { listener, lastSocket, entries } = setup(t);
  listener.start();
  await flush();

  lastSocket().fail();
  t.mock.timers.tick(5_000);
  await flush();
  lastSocket().fail();
  t.mock.timers.tick(10_000);
  await flush();
  lastSocket().open();
  lastSocket().receive("not json");
  lastSocket().serverClose(1006);
  t.mock.timers.tick(20_000);
  await flush();
  lastSocket().fail();
  listener.stop();

  assert.deepEqual(
    entries.filter((entry) => entry.level === "info").map((entry) => entry.message),
    [
      "MELCloud Home push is not connected yet; retrying.",
      "MELCloud Home push connected.",
      "MELCloud Home push disconnected; reconnecting.",
    ],
  );
  assert.ok(entries.length > 3, "details are logged at debug");
  for (const entry of entries) {
    assert.ok(!entry.message.includes(HASH), entry.message);
    assert.ok(!entry.message.includes(encodeURIComponent(HASH)), entry.message);
  }
});
