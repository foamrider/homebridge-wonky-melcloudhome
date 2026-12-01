import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { PlatformAccessory, PlatformConfig, Service } from "homebridge";

import { FAN_SLIDER_QUIET_MS } from "./accessories/ata";
import { MAX_PLAN_DELAY_MS } from "./accessories/shared";
import { DEFAULT_WRITE_DEADLINE_MS } from "./client/coalescer";
import { MelCloudHomePlatform } from "./platform";
import { textResponse } from "./testing/fake-fetch";
import { createTestClient, FAKE_EMAIL, FAKE_PASSWORD, FakeMelCloud } from "./testing/fake-melcloud";
import { hapStatusOf, readCharacteristic, writeCharacteristic } from "./testing/hap";
import { createTestHomebridge } from "./testing/homebridge";
import { createTestLog } from "./testing/logging";

// The real client, platform, and accessories, with only the network replaced by an in-memory
// MELCloud Home and time controlled by mock timers.

const setting = (name: string, value: string) => ({ name, value });

const context = () => ({
  buildings: [
    {
      id: "building-1",
      name: "Home",
      airToAirUnits: [
        {
          id: "ata-1",
          givenDisplayName: "Living Room",
          settings: [
            setting("Power", "False"),
            setting("OperationMode", "Cool"),
            setting("SetTemperature", "24"),
            setting("RoomTemperature", "22"),
            setting("SetFanSpeed", "Auto"),
            setting("VaneVerticalDirection", "Auto"),
            setting("InStandbyMode", "False"),
          ],
          capabilities: { hasHalfDegreeIncrements: true, numberOfFanSpeeds: 5 },
        },
      ],
      airToWaterUnits: [
        {
          id: "atw-1",
          givenDisplayName: "Heat Pump",
          settings: [
            setting("Power", "True"),
            setting("OperationMode", "Stop"),
            setting("OperationModeZone1", "HeatCurve"),
            setting("SetTemperatureZone1", "21"),
            setting("RoomTemperatureZone1", "20.5"),
            setting("SetTankWaterTemperature", "48"),
            setting("TankWaterTemperature", "46"),
            setting("ForcedHotWaterMode", "False"),
            setting("InStandbyMode", "False"),
          ],
          capabilities: { hasHotWater: true, hasHalfDegrees: false },
        },
      ],
    },
  ],
  guestBuildings: [],
});

/** Lets promise chains and setImmediate callbacks run; setImmediate is not mocked. */
const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

const required = <T>(value: T | undefined, what: string): T => {
  assert.ok(value, `${what} exists`);
  return value;
};

const startPlatform = async (t: TestContext, initialContext = context()) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 10, 22, 12) });
  const server = new FakeMelCloud();
  server.context = initialContext;
  const { client } = createTestClient(server);
  const { api, calls } = createTestHomebridge();
  const { log, entries } = createTestLog();
  const config: PlatformConfig = {
    platform: "MelCloudHome",
    email: FAKE_EMAIL,
    password: FAKE_PASSWORD,
  };

  const platform = new MelCloudHomePlatform(log, config, api, {
    createClient: () => client,
    createPushListener: () => ({ start: () => undefined, stop: () => undefined }),
    random: () => 0.5,
  });
  t.after(() => api.signalShutdown());

  api.signalFinished();
  await flush();

  const accessory = (unitId: string): PlatformAccessory =>
    required(
      calls.registered.find((candidate) => candidate.context.unitId === unitId),
      `accessory ${unitId}`,
    );

  return { platform, server, api, accessory, entries };
};

/** Runs HomeKit writes to completion: the accessory batches them, then the client merges them. */
const completeWrites = async (t: TestContext, writes: Array<Promise<void>>): Promise<void> => {
  await flush();
  t.mock.timers.tick(1);
  await flush();
  await Promise.all(writes);
};

const service = (accessory: PlatformAccessory, found: Service | undefined): Service =>
  required(found, `a service on ${accessory.displayName}`);

test("a write is sent well before HAP's write timeout, or not at all", () => {
  const { api } = createTestHomebridge();
  // HAP keeps these private; they are 3 s and 6 s in HAP 0.12, 0.13, and 2.x.
  const warning: unknown = Reflect.get(api.hap.Accessory, "TIMEOUT_WARNING");
  const afterWarning: unknown = Reflect.get(api.hap.Accessory, "TIMEOUT_AFTER_WARNING");
  assert.equal(typeof warning, "number");
  assert.equal(typeof afterWarning, "number");
  const hapTimeoutMs = Number(warning) + Number(afterWarning);

  // The accessory plans a write within its budget, then the client sends it within its deadline.
  const latestDispatchMs = MAX_PLAN_DELAY_MS + DEFAULT_WRITE_DEADLINE_MS;
  assert.ok(
    latestDispatchMs <= hapTimeoutMs - 1_000,
    `the latest send at ${latestDispatchMs} ms leaves less than 1 s before HAP's ${hapTimeoutMs} ms`,
  );
});

test("a HomeKit scene that turns an AC on sends one request with power, mode, and setpoint", async (t) => {
  const { server, api, accessory, entries } = await startPlatform(t);
  const { Characteristic: C, Service: S } = api.hap;
  const ata = accessory("ata-1");
  const heaterCooler = service(ata, ata.getService(S.HeaterCooler));

  await completeWrites(t, [
    writeCharacteristic(heaterCooler.getCharacteristic(C.Active), C.Active.ACTIVE),
    writeCharacteristic(
      heaterCooler.getCharacteristic(C.TargetHeaterCoolerState),
      C.TargetHeaterCoolerState.HEAT,
    ),
    writeCharacteristic(heaterCooler.getCharacteristic(C.HeatingThresholdTemperature), 21.3),
  ]);

  const puts = server.requestsTo("PUT mobile.bff.melcloudhome.com/monitor/ataunit/ata-1");
  assert.equal(puts.length, 1, "one request for one HomeKit write");
  const body: unknown = JSON.parse(required(puts[0], "the PUT").body);
  assert.deepEqual(body, {
    power: true,
    operationMode: "Heat",
    setFanSpeed: null,
    vaneHorizontalDirection: null,
    vaneVerticalDirection: null,
    setTemperature: 21.5,
    temperatureIncrementOverride: null,
    inStandbyMode: null,
  });
  assert.equal(heaterCooler.getCharacteristic(C.HeatingThresholdTemperature).value, 21.5);
  assert.ok(
    entries.every((entry) => !entry.message.includes(FAKE_PASSWORD)),
    "the password never reaches the log",
  );
});

test("setting the ATA fan slider to 0 % switches to Auto and keeps the AC on", async (t) => {
  const { server, api, accessory } = await startPlatform(t);
  const { Characteristic: C, Service: S } = api.hap;
  const ata = accessory("ata-1");
  const heaterCooler = service(ata, ata.getService(S.HeaterCooler));
  const fan = service(ata, ata.getService(S.Fanv2));

  // Turn on at speed Two first, then drag the fan slider to 0 % (Apple Home sends Active=0 + Speed=0).
  const turnOn = [
    writeCharacteristic(heaterCooler.getCharacteristic(C.Active), C.Active.ACTIVE),
    writeCharacteristic(fan.getCharacteristic(C.RotationSpeed), 40),
  ];
  await flush();
  t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
  await flush();
  t.mock.timers.tick(1);
  await flush();
  await Promise.all(turnOn);

  const toAuto = [
    writeCharacteristic(fan.getCharacteristic(C.Active), C.Active.INACTIVE),
    writeCharacteristic(fan.getCharacteristic(C.RotationSpeed), 0),
  ];
  await flush();
  t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
  await flush();
  t.mock.timers.tick(1);
  await flush();
  await Promise.all(toAuto);

  const puts = server.requestsTo("PUT mobile.bff.melcloudhome.com/monitor/ataunit/ata-1");
  assert.equal(puts.length, 2);
  const body: unknown = JSON.parse(required(puts[1], "the Auto PUT").body);
  assert.deepEqual(body, {
    power: null,
    operationMode: null,
    setFanSpeed: "Auto",
    vaneHorizontalDirection: null,
    vaneVerticalDirection: null,
    setTemperature: null,
    temperatureIncrementOverride: null,
    inStandbyMode: null,
  });
  assert.equal(heaterCooler.getCharacteristic(C.Active).value, C.Active.ACTIVE);
  assert.equal(fan.getCharacteristic(C.Active).value, C.Active.INACTIVE);
  assert.equal(fan.getCharacteristic(C.RotationSpeed).value, 0);
  assert.equal(fan.getCharacteristic(C.TargetFanState).value, C.TargetFanState.AUTO);
});

test("the hot water thermostat sets a 50 °C tank target", async (t) => {
  const { server, api, accessory } = await startPlatform(t);
  const { Characteristic: C, Service: S } = api.hap;
  const atw = accessory("atw-1");
  const target = service(atw, atw.getServiceById(S.Thermostat, "dhw")).getCharacteristic(
    C.TargetTemperature,
  );
  assert.equal(target.value, 48);

  await completeWrites(t, [writeCharacteristic(target, 50)]);

  const puts = server.requestsTo("PUT mobile.bff.melcloudhome.com/monitor/atwunit/atw-1");
  assert.equal(puts.length, 1);
  const body: unknown = JSON.parse(required(puts[0], "the PUT").body);
  assert.deepEqual(body, {
    power: null,
    setTankWaterTemperature: 50,
    forcedHotWaterMode: null,
    setTemperatureZone1: null,
    setTemperatureZone2: null,
    operationModeZone1: null,
    operationModeZone2: null,
    inStandbyMode: null,
    setHeatFlowTemperatureZone1: null,
    setCoolFlowTemperatureZone1: null,
    setHeatFlowTemperatureZone2: null,
    setCoolFlowTemperatureZone2: null,
  });
  assert.equal(target.value, 50);
});

test("choosing Heat on a weather-curve zone keeps the curve and sends nothing", async (t) => {
  const { server, api, accessory } = await startPlatform(t);
  const { Characteristic: C, Service: S } = api.hap;
  const atw = accessory("atw-1");
  const heaterCooler = service(atw, atw.getService(S.HeaterCooler));

  await completeWrites(t, [
    writeCharacteristic(
      heaterCooler.getCharacteristic(C.TargetHeaterCoolerState),
      C.TargetHeaterCoolerState.HEAT,
    ),
  ]);

  assert.deepEqual(server.requestsTo("PUT mobile.bff.melcloudhome.com/monitor/atwunit/atw-1"), []);
});

test("during an outage the accessories answer No Response, and they recover", async (t) => {
  const { server, api, accessory } = await startPlatform(t);
  const { Characteristic: C, Service: S, HAPStatus } = api.hap;
  const ata = accessory("ata-1");
  const active = service(ata, ata.getService(S.HeaterCooler)).getCharacteristic(C.Active);
  assert.equal(await readCharacteristic(active), C.Active.INACTIVE);

  let outage = true;
  server.override("GET mobile.bff.melcloudhome.com/context", () =>
    outage ? textResponse(503, "Service Unavailable") : undefined,
  );

  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(await readCharacteristic(active), C.Active.INACTIVE, "one failed poll is tolerated");

  t.mock.timers.tick(30_000);
  await flush();
  assert.equal(
    await hapStatusOf(readCharacteristic(active)),
    HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    "two failed polls answer No Response",
  );

  outage = false;
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(await readCharacteristic(active), C.Active.INACTIVE, "the next good poll recovers");
});


test("an unknown ATA mode rejects fan power-on without a control PUT", async (t) => {
  const initial = context();
  const building = required(initial.buildings[0], "building");
  const unit = required(building.airToAirUnits[0], "unit");
  unit.settings = unit.settings.filter((value) => value.name !== "OperationMode");
  const { server, api, accessory } = await startPlatform(t, initial);
  const ata = accessory("ata-1");
  const fan = service(ata, ata.getService(api.hap.Service.Fanv2));
  const result = hapStatusOf(writeCharacteristic(fan.getCharacteristic(api.hap.Characteristic.Active), 1));
  await flush();
  assert.equal(await result, api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.equal(server.requestsTo("PUT mobile.bff.melcloudhome.com/monitor/ataunit/ata-1").length, 0);
});


test("partial context polls preserve explicitly reported fan capabilities", async (t) => {
  const initial = context();
  const unit = required(required(initial.buildings[0], "building").airToAirUnits[0], "unit");
  Object.assign(unit.capabilities, { hasAutomaticFanSpeed: false, numberOfFanSpeeds: 2 });
  const { server, api, accessory } = await startPlatform(t, initial);
  const fan = service(accessory("ata-1"), accessory("ata-1").getService(api.hap.Service.Fanv2));
  const partial = context();
  required(required(partial.buildings[0], "building").airToAirUnits[0], "unit").capabilities = { hasHalfDegreeIncrements: true, numberOfFanSpeeds: 2 };
  Reflect.deleteProperty(required(required(partial.buildings[0], "building").airToAirUnits[0], "unit").capabilities, "numberOfFanSpeeds");
  server.context = partial;
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(fan.getCharacteristic(api.hap.Characteristic.RotationSpeed).props.minStep, 50);
  assert.deepEqual(fan.getCharacteristic(api.hap.Characteristic.TargetFanState).props.validValues, [api.hap.Characteristic.TargetFanState.MANUAL]);
  await completeWrites(t, [writeCharacteristic(fan.getCharacteristic(api.hap.Characteristic.Active), 0)]);
  const puts = server.requestsTo("PUT mobile.bff.melcloudhome.com/monitor/ataunit/ata-1");
  assert.equal(puts.length, 1);
  const body: unknown = JSON.parse(required(puts[0], "power-off PUT").body);
  assert.ok(typeof body === "object" && body !== null && "power" in body && "setFanSpeed" in body);
  assert.equal(body.power, false);
  assert.equal(body.setFanSpeed, null);
});


test("late fan creation retains explicit swing flags omitted by a partial poll", async (t) => {
  const initial = context();
  const unit = required(required(initial.buildings[0], "building").airToAirUnits[0], "unit");
  Object.assign(unit.capabilities, { numberOfFanSpeeds: 0, hasSwing: false, hasAirDirection: false });
  const { server, api, accessory } = await startPlatform(t, initial);
  assert.equal(accessory("ata-1").getService(api.hap.Service.Fanv2), undefined);
  const partial = context();
  required(required(partial.buildings[0], "building").airToAirUnits[0], "unit").capabilities.numberOfFanSpeeds = 2;
  server.context = partial;
  t.mock.timers.tick(60_000);
  await flush();
  const fan = service(accessory("ata-1"), accessory("ata-1").getService(api.hap.Service.Fanv2));
  assert.equal(fan.testCharacteristic(api.hap.Characteristic.SwingMode), false);
});
