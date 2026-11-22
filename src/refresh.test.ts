import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

import { RefreshScheduler } from "./refresh";
import { deferred, settle, type Deferred } from "./testing/async";

const INTERVAL_MS = 60_000;
const DEBOUNCE_MS = 2_000;
const BACKOFF_MS = 30_000;

type Harness = {
  scheduler: RefreshScheduler;
  /** Pending refresh calls in start order. */
  runs: Array<Deferred<void>>;
  successes: number[];
  failures: number[];
};

const createHarness = (): Harness => {
  const runs: Array<Deferred<void>> = [];
  const successes: number[] = [];
  const failures: number[] = [];
  const scheduler = new RefreshScheduler({
    intervalMs: INTERVAL_MS,
    debounceMs: DEBOUNCE_MS,
    refresh: () => {
      const run = deferred<void>();
      runs.push(run);
      return run.promise;
    },
    onSuccess: (previousFailures) => successes.push(previousFailures),
    onFailure: (_error, consecutiveFailures) => {
      failures.push(consecutiveFailures);
      return BACKOFF_MS;
    },
  });
  return { scheduler, runs, successes, failures };
};

const last = <T>(items: T[]): T => {
  const item = items.at(-1);
  assert.ok(item);
  return item;
};

let harness: Harness;

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  harness = createHarness();
});

afterEach(() => {
  mock.timers.reset();
});

// Settles first so that timers scheduled by a just-resolved refresh exist before time moves.
const advance = async (ms: number): Promise<void> => {
  await settle();
  mock.timers.tick(ms);
  await settle();
};

test("start runs once at once, then polls at the interval after each success", async () => {
  harness.scheduler.start();
  harness.scheduler.start();
  assert.equal(harness.runs.length, 1);

  last(harness.runs).resolve();
  await settle();
  await advance(INTERVAL_MS - 1);
  assert.equal(harness.runs.length, 1);

  await advance(1);
  assert.equal(harness.runs.length, 2);
});

test("a slow refresh is never overlapped by the periodic poll", async () => {
  harness.scheduler.start();
  await advance(5 * INTERVAL_MS);

  assert.equal(harness.runs.length, 1);
});

test("requests collapse into one refresh 2 s after the first request", async () => {
  harness.scheduler.start();
  last(harness.runs).resolve();
  await settle();

  harness.scheduler.requestRefresh();
  await advance(1_000);
  harness.scheduler.requestRefresh();
  await advance(999);
  assert.equal(harness.runs.length, 1);

  await advance(1);
  assert.equal(harness.runs.length, 2);
  last(harness.runs).resolve();
  await advance(DEBOUNCE_MS);
  assert.equal(harness.runs.length, 2);
});

test("requests during a refresh cause exactly one more refresh after it", async () => {
  harness.scheduler.start();
  harness.scheduler.requestRefresh();
  await advance(DEBOUNCE_MS);
  harness.scheduler.requestRefresh();
  await advance(DEBOUNCE_MS);
  assert.equal(harness.runs.length, 1);

  harness.runs[0]?.resolve();
  await settle();
  assert.equal(harness.runs.length, 2);

  last(harness.runs).resolve();
  await advance(INTERVAL_MS - 1);
  assert.equal(harness.runs.length, 2);
});

test("a requested refresh resets the poll interval", async () => {
  harness.scheduler.start();
  last(harness.runs).resolve();
  await advance(30_000);

  harness.scheduler.requestRefresh();
  await advance(DEBOUNCE_MS);
  last(harness.runs).resolve();
  await advance(INTERVAL_MS - 1);
  assert.equal(harness.runs.length, 2);

  await advance(1);
  assert.equal(harness.runs.length, 3);
});

test("failures back off, requests respect the backoff, and a success resets the count", async () => {
  harness.scheduler.start();
  last(harness.runs).reject(new Error("down"));
  await settle();
  assert.deepEqual(harness.failures, [1]);

  harness.scheduler.requestRefresh();
  await advance(DEBOUNCE_MS);
  assert.equal(harness.runs.length, 1);

  await advance(BACKOFF_MS - DEBOUNCE_MS);
  assert.equal(harness.runs.length, 2);
  last(harness.runs).reject(new Error("down"));
  await advance(BACKOFF_MS);
  last(harness.runs).resolve();
  await settle();
  assert.deepEqual(harness.failures, [1, 2]);
  assert.deepEqual(harness.successes, [2]);

  await advance(INTERVAL_MS);
  last(harness.runs).reject(new Error("down"));
  await settle();
  assert.deepEqual(harness.failures, [1, 2, 1]);
});

test("stop clears the timers and ignores a refresh still in flight", async () => {
  harness.scheduler.start();
  last(harness.runs).resolve();
  await settle();
  harness.scheduler.requestRefresh();

  harness.scheduler.stop();
  harness.scheduler.requestRefresh();
  await advance(10 * INTERVAL_MS);
  assert.equal(harness.runs.length, 1);
  assert.equal(harness.scheduler.stopped, true);

  const inFlight = createHarness();
  inFlight.scheduler.start();
  inFlight.scheduler.stop();
  last(inFlight.runs).reject(new Error("late"));
  await advance(10 * INTERVAL_MS);
  assert.deepEqual(inFlight.failures, []);
  assert.equal(inFlight.runs.length, 1);
});

test("requests before start are ignored", async () => {
  harness.scheduler.requestRefresh();
  await advance(DEBOUNCE_MS);

  assert.equal(harness.runs.length, 0);
});
