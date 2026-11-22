import assert from "node:assert/strict";
import { test } from "node:test";

import { MelCloudRateLimitError, MelCloudServiceUnavailableError } from "./errors";
import { parseRetryAfterMs, redactUrl, transientStatusError } from "./responses";

const NOW = Date.UTC(2026, 10, 22, 12, 0, 0);

test("Retry-After accepts delay seconds and HTTP dates", () => {
  const cases: Array<[string | undefined, number | undefined]> = [
    ["120", 120_000],
    [" 0 ", 0],
    ["Sun, 22 Nov 2026 12:00:30 GMT", 30_000],
    ["Sun, 22 Nov 2026 11:00:00 GMT", 0],
    ["-5", undefined],
    ["soon", undefined],
    ["", undefined],
    [undefined, undefined],
  ];

  for (const [value, expected] of cases) {
    assert.equal(parseRetryAfterMs(value, NOW), expected, String(value));
  }
});

test("408, 429, and 5xx are transient; other statuses are not", () => {
  const response = (status: number, headers: Record<string, string> = {}) => ({ status, headers, text: "" });

  const throttled = transientStatusError(response(429, { "retry-after": "7" }));
  assert.ok(throttled instanceof MelCloudRateLimitError);
  assert.equal(throttled.retryAfterMs, 7000);
  assert.ok(transientStatusError(response(408)) instanceof MelCloudServiceUnavailableError);
  assert.ok(transientStatusError(response(502)) instanceof MelCloudServiceUnavailableError);
  for (const status of [200, 302, 400, 401, 403, 404]) {
    assert.equal(transientStatusError(response(status)), null, String(status));
  }
});

test("redactUrl hides code, state, hash, and request_uri values", () => {
  assert.equal(
    redactUrl("melcloudhome://?code=secret&state=s1&x=1"),
    "melcloudhome://?code=***&state=***&x=1",
  );
  assert.equal(redactUrl("wss://ws.melcloudhome.com/?hash=abc"), "wss://ws.melcloudhome.com/?hash=***");
  assert.equal(redactUrl("https://a.test/login?request_uri=urn:x"), "https://a.test/login?request_uri=***");
});
