import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import type { PlatformAccessory, PlatformConfig } from "homebridge";

import {
  MelCloudCredentialsError,
  MelCloudNetworkError,
  MelCloudRateLimitError,
  MelCloudServiceUnavailableError,
} from "./client/errors";
import { MelCloudHomePlatform, type PlatformOptions } from "./platform";
import { PLATFORM_NAME } from "./settings";
import { deferred, settle } from "./testing/async";
import { FakeHandler, fakeHandlers, FakePushListener, FakeSession } from "./testing/fake-session";
import { hapStatusOf, readCharacteristic, writeCharacteristic } from "./testing/hap";
import { createTestHomebridge, type TestHomebridgeApi } from "./testing/homebridge";
import { createTestLog, type LogEntry } from "./testing/logging";
import {
  ataCapabilities,
  atwCapabilities,
  ataUnit as baseAtaUnit,
  atwUnit as baseAtwUnit,
} from "./testing/units";
import type { AtaUnit, AtwUnit, MelCloudUnit } from "./types";

/** Platform fixtures: units named after their id, with a fan in Auto and no standby. */
const ataUnit = (id: string, overrides: Partial<AtaUnit> = {}): AtaUnit =>
  baseAtaUnit({
    id,
    name: `ATA ${id}`,
    setFanSpeed: "Auto",
    capabilities: ataCapabilities({ hasStandby: false }),
    ...overrides,
  });

/** Platform fixtures: a heat-only unit with a hot water tank and one zone. */
const atwUnit = (id: string, overrides: Partial<AtwUnit> = {}): AtwUnit =>
  baseAtwUnit({
    id,
    name: `ATW ${id}`,
    tankWaterTemperature: 48,
    capabilities: atwCapabilities({ hasCoolingMode: false, hasHalfDegrees: false, hasStandby: false }),
    ...overrides,
  });

const START = Date.UTC(2026, 10, 22, 12, 0, 0);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const EMAIL = "user@example.com";
const PASSWORD = "correct-horse-battery";

type SetupOptions = {
  config?: Record<string, unknown>;
  /** Use the real ATA/ATW accessory classes instead of fake handlers. */
  realHandlers?: boolean;
  /** Called with the API to build accessories that Homebridge restores from its cache. */
  cached?: (api: TestHomebridgeApi) => PlatformAccessory[];
  createPushListener?: PlatformOptions["createPushListener"];
};

const setup = (options: SetupOptions = {}) => {
  const { api, calls } = createTestHomebridge();
  const { log, entries } = createTestLog();
  const session = new FakeSession();
  const handlers = fakeHandlers();
  const pushes: FakePushListener[] = [];
  let clientsCreated = 0;

  const config: PlatformConfig = {
    platform: PLATFORM_NAME,
    email: EMAIL,
    password: PASSWORD,
    ...options.config,
  };
  const platform = new MelCloudHomePlatform(log, config, api, {
    createClient: () => {
      clientsCreated += 1;
      return session;
    },
    handlers: options.realHandlers ? undefined : handlers.factories,
    createPushListener:
      options.createPushListener ??
      ((pushOptions) => {
        const push = new FakePushListener(pushOptions);
        pushes.push(push);
        return push;
      }),
    random: () => 0.5,
  });

  const cached = options.cached?.(api) ?? [];
  for (const accessory of cached) {
    platform.configureAccessory(accessory);
  }

  return {
    api,
    calls,
    entries,
    session,
    created: handlers.created,
    pushes,
    cached,
    clientsCreated: () => clientsCreated,
    launch: async () => {
      api.signalFinished();
      await settle();
    },
  };
};

// Settles first so that timers scheduled by a just-resolved call exist before time moves.
const advance = async (ms: number): Promise<void> => {
  await settle();
  mock.timers.tick(ms);
  await settle();
};

const handlerFor = (created: FakeHandler[], unitId: string): FakeHandler => {
  const handler = created.find((item) => item.unitId === unitId);
  assert.ok(handler, `no handler for ${unitId}`);
  return handler;
};

const levels = (entries: LogEntry[], level: string): string[] =>
  entries.filter((entry) => entry.level === level).map((entry) => entry.message);

const cachedHeaterCooler = (
  api: TestHomebridgeApi,
  unit: MelCloudUnit,
  type: unknown = unit.type,
): PlatformAccessory => {
  const accessory = new api.platformAccessory(unit.name, api.hap.uuid.generate(unit.id));
  accessory.addService(api.hap.Service.HeaterCooler, unit.name);
  if (type !== undefined) {
    accessory.context.type = type;
  }
  return accessory;
};

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: START });
});

afterEach(() => {
  mock.timers.reset();
});

describe("startup login (C1)", () => {
  test("transient failures are retried after 30 s, then 60 s, and polling starts on success", async () => {
    const harness = setup();
    harness.session.loginOutcomes.push(
      new MelCloudNetworkError("socket hang up"),
      new MelCloudServiceUnavailableError(503),
    );
    harness.session.units = [ataUnit("a")];

    await harness.launch();
    assert.equal(harness.session.logins.length, 1);
    assert.equal(harness.session.fetchCount, 0);

    await advance(30 * SECOND - 1);
    assert.equal(harness.session.logins.length, 1);
    await advance(1);
    assert.equal(harness.session.logins.length, 2);

    await advance(60 * SECOND);
    assert.equal(harness.session.logins.length, 3);
    assert.deepEqual(harness.session.logins[2], { email: EMAIL, password: PASSWORD });
    assert.equal(harness.session.fetchCount, 1);
    assert.equal(harness.calls.registered.length, 1);

    await advance(60 * SECOND);
    assert.equal(harness.session.fetchCount, 2);
    assert.equal(harness.session.logins.length, 3);
  });

  test("rejected credentials log one error and retry after 15 min, then 30 min", async () => {
    const harness = setup();
    harness.session.loginOutcomes.push(
      new MelCloudCredentialsError(),
      new MelCloudCredentialsError(),
    );

    await harness.launch();
    await advance(15 * MINUTE - 1);
    assert.equal(harness.session.logins.length, 1);
    await advance(1);
    assert.equal(harness.session.logins.length, 2);
    await advance(30 * MINUTE - 1);
    assert.equal(harness.session.logins.length, 2);
    await advance(1);
    assert.equal(harness.session.logins.length, 3);
    assert.equal(harness.session.fetchCount, 1);

    const errors = levels(harness.entries, "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? "", /check email and password/);
    assert.match(errors[0] ?? "", /15 min/);
  });

  test("a rate limit waits for the server's Retry-After", async () => {
    const harness = setup();
    harness.session.loginOutcomes.push(new MelCloudRateLimitError(10 * MINUTE));

    await harness.launch();
    await advance(10 * MINUTE - 1);
    assert.equal(harness.session.logins.length, 1);
    await advance(1);
    assert.equal(harness.session.logins.length, 2);
  });

  test("a failed first fetch after a good login retries the fetch, not the login", async () => {
    const harness = setup();
    harness.session.fetchOutcomes.push(new MelCloudNetworkError("reset"));

    await harness.launch();
    await advance(30 * SECOND);

    assert.equal(harness.session.logins.length, 1);
    assert.equal(harness.session.fetchCount, 2);
  });
});

describe("cached accessories before data (C2)", () => {
  test("answer No Response until their real handler exists", async () => {
    const unit = ataUnit("a");
    const harness = setup({
      realHandlers: true,
      cached: (api) => [cachedHeaterCooler(api, unit)],
    });
    const { Characteristic, HAPStatus, Service } = harness.api.hap;
    const accessory = harness.cached[0];
    assert.ok(accessory);
    const heaterCooler = accessory.getService(Service.HeaterCooler);
    assert.ok(heaterCooler);
    const active = heaterCooler.getCharacteristic(Characteristic.Active);
    const name = heaterCooler.getCharacteristic(Characteristic.Name);
    const manufacturer = accessory
      .getService(Service.AccessoryInformation)
      ?.getCharacteristic(Characteristic.Manufacturer);
    assert.ok(manufacturer);

    harness.session.loginOutcomes.push(new MelCloudNetworkError("offline"));
    await harness.launch();

    const failure = HAPStatus.SERVICE_COMMUNICATION_FAILURE;
    assert.equal(await hapStatusOf(readCharacteristic(active)), failure);
    assert.equal(await hapStatusOf(writeCharacteristic(active, 1)), failure);
    assert.equal(await hapStatusOf(readCharacteristic(name)), failure);
    assert.equal(await hapStatusOf(readCharacteristic(manufacturer)), null);

    harness.session.units = [unit];
    await advance(30 * SECOND);

    assert.equal(await readCharacteristic(active), Characteristic.Active.ACTIVE);
    assert.equal(await hapStatusOf(readCharacteristic(name)), null);
    assert.deepEqual(harness.calls.registered, []);
  });

  test("a name read during No Response is readable again after recovery, with its saved value", async () => {
    const unit = ataUnit("a", { capabilities: ataCapabilities({ hasStandby: true }) });
    const harness = setup({
      realHandlers: true,
      config: { enableStandby: true },
      cached: (api) => {
        const accessory = cachedHeaterCooler(api, unit);
        const standby = accessory.addService(api.hap.Service.Switch, "Standby", "standby");
        standby.addOptionalCharacteristic(api.hap.Characteristic.ConfiguredName);
        standby.setCharacteristic(api.hap.Characteristic.ConfiguredName, "Night Mode");
        return [accessory];
      },
    });
    const { Characteristic, HAPStatus, Service } = harness.api.hap;
    const configuredName = harness.cached[0]
      ?.getServiceById(Service.Switch, "standby")
      ?.getCharacteristic(Characteristic.ConfiguredName);
    assert.ok(configuredName);

    harness.session.loginOutcomes.push(new MelCloudNetworkError("offline"));
    await harness.launch();
    assert.equal(
      await hapStatusOf(readCharacteristic(configuredName)),
      HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );

    harness.session.units = [unit];
    await advance(30 * SECOND);

    assert.equal(await readCharacteristic(configuredName), "Night Mode");
  });

  test("a cached accessory whose unit is missing keeps answering No Response", async () => {
    const harness = setup({
      cached: (api) => [cachedHeaterCooler(api, ataUnit("gone"))],
    });
    harness.session.units = [ataUnit("a")];
    await harness.launch();

    const active = harness.cached[0]
      ?.getService(harness.api.hap.Service.HeaterCooler)
      ?.getCharacteristic(harness.api.hap.Characteristic.Active);
    assert.ok(active);
    assert.equal(
      await hapStatusOf(readCharacteristic(active)),
      harness.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
  });
});

describe("refresh scheduling (C3)", () => {
  test("a slow poll is never overlapped and an accessory request runs once after it", async () => {
    const harness = setup();
    harness.session.units = [ataUnit("a")];
    await harness.launch();
    const handler = handlerFor(harness.created, "a");

    const slow = deferred<MelCloudUnit[]>();
    harness.session.fetchOutcomes.push(slow);
    await advance(60 * SECOND);
    assert.equal(harness.session.fetchCount, 2);

    handler.refresh.requestRefresh();
    await advance(2 * SECOND);
    await advance(10 * MINUTE);
    assert.equal(harness.session.fetchCount, 2);

    slow.resolve([ataUnit("a")]);
    await settle();
    assert.equal(harness.session.fetchCount, 3);
    await advance(60 * SECOND - 1);
    assert.equal(harness.session.fetchCount, 3);
  });

  test("requestRefresh is debounced 2 s and waits for an active backoff", async () => {
    const harness = setup();
    harness.session.units = [ataUnit("a")];
    await harness.launch();
    const handler = handlerFor(harness.created, "a");

    handler.refresh.requestRefresh();
    handler.refresh.requestRefresh();
    await advance(2 * SECOND - 1);
    assert.equal(harness.session.fetchCount, 1);
    await advance(1);
    assert.equal(harness.session.fetchCount, 2);

    harness.session.fetchOutcomes.push(new MelCloudNetworkError("reset"));
    await advance(60 * SECOND);
    assert.equal(harness.session.fetchCount, 3);
    handler.refresh.requestRefresh();
    await advance(2 * SECOND);
    assert.equal(harness.session.fetchCount, 3);
    await advance(28 * SECOND);
    assert.equal(harness.session.fetchCount, 4);
  });

  test("poll failures back off 30 s, 60 s, 120 s and reset after a success", async () => {
    const harness = setup();
    harness.session.units = [ataUnit("a")];
    await harness.launch();

    const reset = new MelCloudNetworkError("reset");
    harness.session.fetchOutcomes.push(reset, reset, reset);
    await advance(60 * SECOND);
    const failedAt = harness.session.fetchCount;
    await advance(30 * SECOND);
    assert.equal(harness.session.fetchCount, failedAt + 1);
    await advance(60 * SECOND);
    assert.equal(harness.session.fetchCount, failedAt + 2);
    await advance(120 * SECOND - 1);
    assert.equal(harness.session.fetchCount, failedAt + 2);
    await advance(1);
    assert.equal(harness.session.fetchCount, failedAt + 3);

    harness.session.fetchOutcomes.push(reset);
    await advance(60 * SECOND);
    await advance(30 * SECOND);
    assert.equal(harness.session.fetchCount, failedAt + 5);
  });

  test("shutdown stops polling, push, and ignores a poll still in flight", async () => {
    const harness = setup();
    harness.session.units = [ataUnit("a")];
    await harness.launch();

    const inFlight = deferred<MelCloudUnit[]>();
    harness.session.fetchOutcomes.push(inFlight);
    await advance(60 * SECOND);
    harness.api.signalShutdown();
    inFlight.resolve([ataUnit("a"), ataUnit("b")]);
    await advance(DAY);

    assert.equal(harness.session.fetchCount, 2);
    assert.equal(harness.calls.registered.length, 1);
    assert.equal(harness.pushes[0]?.stopped, 1);
  });
});

describe("reachability (C4)", () => {
  test("handlers become unreachable after 2 failed polls and reachable after a success", async () => {
    const harness = setup();
    harness.session.units = [ataUnit("a"), atwUnit("w")];
    await harness.launch();
    const ata = handlerFor(harness.created, "a");
    const atw = handlerFor(harness.created, "w");
    assert.deepEqual(ata.reachable, [true]);
    assert.deepEqual(
      atw.updates.map((item) => item.fetchedAt),
      [START],
    );

    const reset = new MelCloudNetworkError("reset");
    harness.session.fetchOutcomes.push(reset);
    await advance(60 * SECOND);
    assert.deepEqual(ata.reachable, [true]);

    harness.session.fetchOutcomes.push(reset);
    await advance(30 * SECOND);
    assert.deepEqual(ata.reachable, [true, false]);
    assert.deepEqual(atw.reachable, [true, false]);

    const slow = deferred<MelCloudUnit[]>();
    harness.session.fetchOutcomes.push(slow);
    await advance(60 * SECOND);
    const requestedAt = Date.now();
    await advance(5 * SECOND);
    slow.resolve([ataUnit("a", { roomTemperature: 23 }), atwUnit("w")]);
    await settle();

    assert.deepEqual(ata.reachable, [true, false, true]);
    assert.deepEqual(atw.reachable, [true, false, true]);
    const lastUpdate = ata.updates.at(-1);
    assert.equal(lastUpdate?.fetchedAt, requestedAt);
    assert.equal(lastUpdate?.unit.type === "ata" && lastUpdate.unit.roomTemperature, 23);
  });
});

describe("missing units (C5)", () => {
  test("a missing unit is kept unreachable for 7 days, then removed", async () => {
    const harness = setup({ config: { pollingIntervalSeconds: 3600 } });
    harness.session.units = [ataUnit("a"), ataUnit("b")];
    await harness.launch();
    const missing = handlerFor(harness.created, "b");
    const accessory = harness.calls.registered[1];
    assert.ok(accessory);

    harness.session.units = [ataUnit("a")];
    await advance(HOUR);
    const missingSince = Date.now();
    assert.equal(accessory.context.missingSince, missingSince);
    assert.deepEqual(harness.calls.updated, [accessory]);
    assert.deepEqual(missing.reachable, [true, false]);

    for (let hour = 1; hour < 7 * 24; hour += 1) {
      await advance(HOUR);
    }
    assert.equal(Date.now() - missingSince, 7 * DAY - HOUR);
    assert.deepEqual(harness.calls.unregistered, []);
    assert.equal(missing.reachable.at(-1), false);

    await advance(HOUR);
    assert.deepEqual(harness.calls.unregistered, [accessory]);
    assert.deepEqual(harness.calls.updated, [accessory]);
  });

  test("a unit that returns is cleared and reachable again", async () => {
    const harness = setup();
    harness.session.units = [ataUnit("a"), ataUnit("b")];
    await harness.launch();
    const returning = handlerFor(harness.created, "b");
    const accessory = harness.calls.registered[1];
    assert.ok(accessory);

    harness.session.units = [ataUnit("a")];
    await advance(60 * SECOND);
    harness.session.units = [ataUnit("a"), ataUnit("b")];
    await advance(60 * SECOND);

    assert.equal(accessory.context.missingSince, undefined);
    assert.deepEqual(harness.calls.updated, [accessory, accessory]);
    assert.deepEqual(returning.reachable, [true, false, true]);
    assert.equal(harness.calls.registered.length, 2);
  });

  test("an empty unit list removes and marks nothing", async () => {
    const harness = setup();
    harness.session.units = [ataUnit("a")];
    await harness.launch();
    const accessory = harness.calls.registered[0];
    assert.ok(accessory);

    harness.session.units = [];
    await advance(60 * SECOND);
    await advance(60 * SECOND);

    assert.equal(accessory.context.missingSince, undefined);
    assert.deepEqual(harness.calls.unregistered, []);
    assert.deepEqual(harness.calls.updated, []);
    assert.equal(
      levels(harness.entries, "warn").filter((message) => /no units/.test(message)).length,
      1,
    );
  });

  test("absence persisted before a restart counts toward the 7 days", async () => {
    const harness = setup({
      cached: (api) => {
        const stale = cachedHeaterCooler(api, ataUnit("old"));
        stale.context.missingSince = START - 7 * DAY;
        const recent = cachedHeaterCooler(api, ataUnit("recent"));
        recent.context.missingSince = START - DAY;
        return [stale, recent];
      },
    });
    harness.session.units = [ataUnit("a")];
    await harness.launch();

    assert.deepEqual(harness.calls.unregistered, [harness.cached[0]]);
    assert.equal(harness.cached[1]?.context.missingSince, START - DAY);
  });
});

describe("configuration (C6)", () => {
  test("missing credentials log one error and start nothing", async () => {
    const harness = setup({
      config: { password: "" },
      cached: (api) => [cachedHeaterCooler(api, ataUnit("a"))],
    });
    await harness.launch();
    await advance(DAY);

    assert.equal(harness.clientsCreated(), 0);
    assert.deepEqual(harness.session.logins, []);
    assert.deepEqual(
      harness.entries.filter((entry) => entry.level !== "debug").map((entry) => entry.level),
      ["error"],
    );
    harness.api.signalShutdown();

    const active = harness.cached[0]
      ?.getService(harness.api.hap.Service.HeaterCooler)
      ?.getCharacteristic(harness.api.hap.Characteristic.Active);
    assert.ok(active);
    assert.equal(
      await hapStatusOf(writeCharacteristic(active, 1)),
      harness.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
  });

  test("the configured polling interval is clamped", async () => {
    const harness = setup({ config: { pollingIntervalSeconds: 5 } });
    await harness.launch();

    await advance(30 * SECOND - 1);
    assert.equal(harness.session.fetchCount, 1);
    await advance(1);
    assert.equal(harness.session.fetchCount, 2);
  });
});

describe("push updates (C7)", () => {
  test("one listener starts after the first login and its events request a refresh", async () => {
    const harness = setup();
    harness.session.loginOutcomes.push(new MelCloudNetworkError("offline"));
    await harness.launch();
    assert.equal(harness.pushes.length, 0);

    await advance(30 * SECOND);
    assert.equal(harness.pushes.length, 1);
    const push = harness.pushes[0];
    assert.ok(push);
    assert.equal(push.started, 1);

    assert.equal(await push.options.getHash(), "hash");
    assert.equal(harness.session.hashCount, 1);

    const fetches = harness.session.fetchCount;
    push.options.onUnitChanged("a");
    push.options.onUnitChanged("b");
    await advance(2 * SECOND);
    assert.equal(harness.session.fetchCount, fetches + 1);

    await advance(10 * MINUTE);
    assert.equal(harness.pushes.length, 1);
    harness.api.signalShutdown();
    assert.equal(push.stopped, 1);
  });

  test("a push listener that fails to start does not affect polling", async () => {
    const harness = setup({
      createPushListener: () => ({
        start: () => {
          throw new Error("no WebSocket");
        },
        stop: () => undefined,
      }),
    });
    harness.session.units = [ataUnit("a")];
    await harness.launch();
    await advance(60 * SECOND);

    assert.equal(harness.session.fetchCount, 2);
    assert.deepEqual(handlerFor(harness.created, "a").reachable, [true, true]);
    assert.equal(levels(harness.entries, "warn").length, 1);
  });
});

describe("logging (C8)", () => {
  test("an outage logs its start, the unreachable state, and the recovery once each", async () => {
    const harness = setup();
    harness.session.units = [ataUnit("a")];
    await harness.launch();
    const before = harness.entries.length;

    harness.session.fetchOutcomes.push(
      ...Array.from({ length: 6 }, () => new MelCloudServiceUnavailableError(503)),
    );
    await advance(60 * SECOND);
    for (const delay of [30, 60, 120, 240, 480, 900]) {
      await advance(delay * SECOND);
    }
    assert.equal(harness.session.fetchCount, 8);

    const outage = harness.entries.slice(before);
    assert.deepEqual(levels(outage, "error"), []);
    assert.deepEqual(levels(outage, "warn"), [
      "MELCloud Home refresh failed: MELCloud Home service unavailable (HTTP 503). Retrying in 30 s.",
      "MELCloud Home failed 2 times in a row; accessories show No Response until it recovers.",
    ]);
    assert.deepEqual(levels(outage, "info"), [
      "MELCloud Home connection restored after 6 failed attempt(s).",
    ]);
    assert.equal(levels(outage, "debug").filter((line) => /failed again/.test(line)).length, 5);
  });

  test("no log line contains the password", async () => {
    const harness = setup();
    harness.session.loginOutcomes.push(new MelCloudCredentialsError());
    await harness.launch();
    await advance(15 * MINUTE);

    assert.equal(
      harness.entries.some((entry) => entry.message.includes(PASSWORD)),
      false,
    );
  });
});

describe("accessory registration (C9)", () => {
  test("a new unit is registered once, also when the cloud lists it twice", async () => {
    const harness = setup();
    harness.session.units = [ataUnit("a"), ataUnit("a")];
    await harness.launch();
    await advance(60 * SECOND);

    assert.equal(harness.calls.registered.length, 1);
    assert.equal(harness.created.length, 1);
    assert.equal(handlerFor(harness.created, "a").updates.length, 2);
  });

  test("a cached accessory whose unit changed type is replaced, not given the wrong handler", async () => {
    const harness = setup({
      cached: (api) => [cachedHeaterCooler(api, atwUnit("x"), "ata")],
    });
    harness.session.units = [atwUnit("x")];
    await harness.launch();

    assert.deepEqual(harness.calls.unregistered, harness.cached);
    assert.equal(harness.calls.registered.length, 1);
    assert.notEqual(harness.calls.registered[0], harness.cached[0]);
    assert.deepEqual(
      harness.created.map((handler) => handler.type),
      ["atw"],
    );
  });

  test("a unit that changes type while running gets a new handler of the new type", async () => {
    const harness = setup();
    harness.session.units = [ataUnit("x")];
    await harness.launch();
    const ata = handlerFor(harness.created, "x");

    harness.session.units = [atwUnit("x")];
    await advance(60 * SECOND);

    assert.equal(ata.updates.length, 1);
    assert.deepEqual(
      harness.created.map((handler) => handler.type),
      ["ata", "atw"],
    );
    assert.equal(harness.calls.unregistered.length, 1);
    assert.equal(harness.calls.registered.length, 2);
  });

  test("a new accessory gets a name that HomeKit accepts", async () => {
    const harness = setup();
    harness.session.units = [
      ataUnit("new", { name: "Living Room #2" }),
      ataUnit("kept", { name: "Stue-Varmepumpe" }),
    ];
    await harness.launch();

    assert.deepEqual(
      harness.calls.registered.map((accessory) => accessory.displayName),
      ["Living Room 2", "Stue-Varmepumpe"],
    );
  });

  // Decided when the test is defined: on Node 22, a test that skips itself at run time does not
  // run afterEach, which would leave the mock timers enabled for the next test.
  const renameSupported =
    typeof Reflect.get(createTestHomebridge().api.platformAccessory.prototype, "updateDisplayName") ===
    "function";

  test(
    "a cached accessory with a name HomeKit rejects is renamed once",
    { skip: renameSupported ? false : "this Homebridge version cannot rename accessories; see the Homebridge 1.8 test" },
    async () => {
    const harness = setup({
      cached: (api) => [cachedHeaterCooler(api, ataUnit("old", { name: "Varmepumpe #1" }))],
    });
    const cached = harness.cached[0];
    assert.ok(cached);
    harness.session.units = [ataUnit("old", { name: "Varmepumpe #1" })];
    await harness.launch();

    assert.equal(cached.displayName, "Varmepumpe 1");
    assert.ok(harness.calls.updated.includes(cached), "the new name is persisted");
    },
  );

  test("on Homebridge 1.8, which cannot rename, a cached accessory keeps its name and still works", async () => {
    const harness = setup({
      cached: (api) => {
        const accessory = cachedHeaterCooler(api, ataUnit("old", { name: "Varmepumpe #1" }));
        // Homebridge 1.8's PlatformAccessory has no updateDisplayName.
        Object.defineProperty(accessory, "updateDisplayName", { value: undefined });
        return [accessory];
      },
    });
    harness.session.units = [ataUnit("old", { name: "Varmepumpe #1" }), ataUnit("new")];
    await harness.launch();

    assert.equal(harness.cached[0]?.displayName, "Varmepumpe #1");
    assert.deepEqual(
      harness.created.map((handler) => handler.unitId).sort(),
      ["new", "old"],
      "both units get a handler",
    );
    assert.deepEqual(levels(harness.entries, "error"), []);
  });

  test("a cached accessory without a stored type is reused", async () => {
    const harness = setup({
      cached: (api) => [cachedHeaterCooler(api, ataUnit("a"), undefined)],
    });
    harness.session.units = [ataUnit("a")];
    await harness.launch();

    assert.deepEqual(harness.calls.registered, []);
    assert.deepEqual(harness.calls.unregistered, []);
    assert.equal(handlerFor(harness.created, "a").accessoryUuid, harness.cached[0]?.UUID);
  });
});
