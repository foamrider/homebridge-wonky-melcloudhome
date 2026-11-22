import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { PlatformConfig } from "homebridge";

import {
  DEFAULT_POLLING_INTERVAL_SECONDS,
  MAX_POLLING_INTERVAL_SECONDS,
  MIN_POLLING_INTERVAL_SECONDS,
  parseConfig,
} from "./config";
import { createTestLog } from "./testing/logging";

const platformConfig = (values: Record<string, unknown>): PlatformConfig => ({
  platform: "MelCloudHome",
  email: "user@example.com",
  password: "secret",
  ...values,
});

test("missing or empty credentials log one error and return no config", () => {
  const cases = [
    { email: undefined },
    { password: undefined },
    { email: "" },
    { email: "   " },
    { password: "" },
    { email: 42 },
  ];

  for (const values of cases) {
    const { log, entries } = createTestLog();

    assert.equal(parseConfig(log, platformConfig(values)), undefined, JSON.stringify(values));
    assert.deepEqual(
      entries.map((entry) => entry.level),
      ["error"],
    );
    assert.match(entries[0]?.message ?? "", /email and password are required/);
  }
});

test("the polling interval is clamped to 30..3600 s and defaults to 60 s", () => {
  const cases: Array<[unknown, number]> = [
    [undefined, 60],
    [10, 30],
    [30, 30],
    [600, 600],
    [5000, 3600],
    [90.4, 90],
    ["120", 60],
    [Number.NaN, 60],
    [Number.POSITIVE_INFINITY, 60],
    [null, 60],
  ];

  for (const [value, expected] of cases) {
    const { log } = createTestLog();
    const config = parseConfig(log, platformConfig({ pollingIntervalSeconds: value }));
    assert.equal(config?.polling.pollingIntervalSeconds, expected, String(value));
  }
});

test("invalid booleans fall back to the documented defaults with a warning", () => {
  const { log, entries } = createTestLog();
  const config = parseConfig(
    log,
    platformConfig({ enableFan: "no", enableSwing: 0, enableStandby: "yes", enableDhw: null }),
  );

  assert.deepEqual(
    config && [config.enableFan, config.enableSwing, config.enableStandby, config.enableDhw],
    [true, true, false, true],
  );
  assert.equal(entries.filter((entry) => entry.level === "warn").length, 4);
});

test("valid booleans are used as given and defaults apply when unset", () => {
  const { log, entries } = createTestLog();
  const explicit = parseConfig(
    log,
    platformConfig({ enableFan: false, enableSwing: false, enableStandby: true, enableDhw: false }),
  );
  const defaults = parseConfig(log, platformConfig({}));

  assert.deepEqual(
    explicit && [explicit.enableFan, explicit.enableSwing, explicit.enableStandby, explicit.enableDhw],
    [false, false, true, false],
  );
  assert.deepEqual(
    defaults && [defaults.enableFan, defaults.enableSwing, defaults.enableStandby, defaults.enableDhw],
    [true, true, false, true],
  );
  assert.deepEqual(entries.filter((entry) => entry.level !== "debug"), []);
});

test("the config schema offers the same polling range as the parser", () => {
  // Tests run from build/, so the schema sits one level up.
  const schemaPath = path.join(__dirname, "..", "config.schema.json");
  const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
    schema: { properties: { pollingIntervalSeconds: Record<string, unknown> } };
  };

  const { default: defaultValue, minimum, maximum } = schema.schema.properties.pollingIntervalSeconds;
  assert.deepEqual(
    { defaultValue, minimum, maximum },
    {
      defaultValue: DEFAULT_POLLING_INTERVAL_SECONDS,
      minimum: MIN_POLLING_INTERVAL_SECONDS,
      maximum: MAX_POLLING_INTERVAL_SECONDS,
    },
  );
});
