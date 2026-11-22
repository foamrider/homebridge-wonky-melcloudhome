import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { mock } from "node:test";

import { beforeDeadline, RequestPacer } from "./pacer";
import { MelCloudTimeoutError } from "../client/errors";
import { deferred } from "../testing/fake-fetch";

// setImmediate is not mocked, so this lets queued promise callbacks run between clock steps.
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
});

afterEach(() => {
  mock.timers.reset();
});

test("tasks start one at a time with the minimum spacing between starts", async () => {
  const pacer = new RequestPacer(500);
  const starts: number[] = [];
  const task = () => {
    starts.push(Date.now());
    return Promise.resolve();
  };

  const all = Promise.all([pacer.run(task), pacer.run(task), pacer.run(task)]);
  await flush();
  mock.timers.tick(500);
  await flush();
  mock.timers.tick(500);
  await all;

  assert.deepEqual(starts, [1_000_000, 1_000_500, 1_001_000]);
});

test("a task waits for the previous task to finish", async () => {
  const pacer = new RequestPacer(0);
  const gate = deferred<void>();
  const order: string[] = [];

  const first = pacer.run(async () => {
    order.push("first start");
    await gate.promise;
    order.push("first end");
  });
  const second = pacer.run(() => {
    order.push("second start");
    return Promise.resolve();
  });
  await flush();
  assert.deepEqual(order, ["first start"]);

  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first start", "first end", "second start"]);
});

test("a task still queued at its deadline rejects at once and never runs", async () => {
  const pacer = new RequestPacer(0);
  const gate = deferred<void>();
  let ran = false;

  const blocker = pacer.run(() => gate.promise);
  const late = pacer.run(
    () => {
      ran = true;
      return Promise.resolve();
    },
    { deadline: Date.now() + 8000 },
  );
  const lateResult = late.then(
    () => "resolved",
    (error: unknown) => error,
  );

  mock.timers.tick(7999);
  await flush();
  assert.equal(ran, false);

  mock.timers.tick(1);
  const error = await lateResult;
  assert.ok(error instanceof MelCloudTimeoutError);

  gate.resolve();
  await blocker;
  await flush();
  assert.equal(ran, false);
});

test("a failing task rejects its caller and does not block the queue", async () => {
  const pacer = new RequestPacer(0);

  await assert.rejects(pacer.run(() => Promise.reject(new Error("boom"))), /boom/);
  assert.equal(await pacer.run(() => Promise.resolve(42)), 42);
});

test("beforeDeadline rejects with MelCloudTimeoutError when the work is too slow", async () => {
  const slow = deferred<string>();
  const result = beforeDeadline(slow.promise, Date.now() + 100).catch((error: unknown) => error);

  mock.timers.tick(100);

  assert.ok((await result) instanceof MelCloudTimeoutError);
  assert.equal(await beforeDeadline(Promise.resolve("ok"), Date.now() + 100), "ok");
});
