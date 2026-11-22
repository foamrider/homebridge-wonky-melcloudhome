import assert from "node:assert/strict";
import { test } from "node:test";

import { Backoff, formatDuration } from "./backoff";
import {
  MelCloudApiError,
  MelCloudAuthenticationError,
  MelCloudCredentialsError,
  MelCloudNetworkError,
  MelCloudRateLimitError,
  MelCloudServiceUnavailableError,
  MelCloudTimeoutError,
} from "./client/errors";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const noJitter = (): number => 0.5;

const delays = (backoff: Backoff, error: unknown, count: number): number[] =>
  Array.from({ length: count }, () => backoff.next(error).delayMs);

test("transient failures wait 30 s, doubling to 15 min", () => {
  const transientErrors = [
    new MelCloudNetworkError("reset"),
    new MelCloudTimeoutError("timeout"),
    new MelCloudRateLimitError(),
    new MelCloudServiceUnavailableError(503),
    new MelCloudApiError("bad", 400),
    new MelCloudAuthenticationError("parse"),
  ];

  for (const error of transientErrors) {
    assert.deepEqual(
      delays(new Backoff(noJitter), error, 7),
      [30, 60, 120, 240, 480, 900, 900].map((seconds) => seconds * SECOND),
      error.name,
    );
  }
});

test("rejected credentials wait 15 min, doubling to 6 h, and never give up", () => {
  const backoff = new Backoff(noJitter);
  const error = new MelCloudCredentialsError();

  assert.deepEqual(
    delays(backoff, error, 6).map((ms) => ms / MINUTE),
    [15, 30, 60, 120, 240, 360],
  );
  assert.deepEqual(delays(backoff, error, 50).at(-1), 6 * HOUR);
  assert.equal(backoff.next(error).kind, "credentials");
});

test("jitter varies the delay by at most 20 %", () => {
  const error = new MelCloudNetworkError("reset");

  assert.equal(new Backoff(() => 0).next(error).delayMs, 24 * SECOND);
  assert.equal(new Backoff(() => 0.999_999).next(error).delayMs, 36 * SECOND);
});

test("a server Retry-After is honored up to 1 h", () => {
  const backoff = new Backoff(noJitter);

  assert.equal(backoff.next(new MelCloudRateLimitError(120 * SECOND)).delayMs, 120 * SECOND);
  assert.equal(backoff.next(new MelCloudRateLimitError(5 * HOUR)).delayMs, HOUR);
  assert.equal(backoff.next(new MelCloudRateLimitError(1)).delayMs, 120 * SECOND);
});

test("reset and a change of failure kind restart the sequence", () => {
  const backoff = new Backoff(noJitter);
  const network = new MelCloudNetworkError("reset");

  delays(backoff, network, 3);
  backoff.reset();
  assert.deepEqual(backoff.next(network), { kind: "transient", attempt: 1, delayMs: 30 * SECOND });

  assert.deepEqual(backoff.next(new MelCloudCredentialsError()), {
    kind: "credentials",
    attempt: 1,
    delayMs: 15 * MINUTE,
  });
});

test("durations are formatted for log lines", () => {
  assert.equal(formatDuration(30 * SECOND), "30 s");
  assert.equal(formatDuration(15 * MINUTE), "15 min");
  assert.equal(formatDuration(6 * HOUR), "6.0 h");
});
