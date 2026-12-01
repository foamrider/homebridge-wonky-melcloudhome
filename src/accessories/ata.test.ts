import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";

import type { Characteristic, CharacteristicValue, PlatformAccessory, Service } from "homebridge";

import { hapStatusOf, readCharacteristic, writeCharacteristic } from "../testing/hap";
import type { TestHomebridgeApi } from "../testing/homebridge";
import { ataCapabilities, ataUnit, createAccessoryHarness, testConfig } from "../testing/units";
import type { AtaFanSpeed, AtaUnit, MelCloudHomeConfig } from "../types";
import { AtaAccessory, FAN_SLIDER_QUIET_MS } from "./ata";
import { MAX_PLAN_DELAY_MS } from "./shared";

const setup = (
  unit: AtaUnit = ataUnit(),
  config: MelCloudHomeConfig = testConfig(),
  existing?: { api: TestHomebridgeApi; accessory: PlatformAccessory },
) => {
  const harness = createAccessoryHarness(unit.id, existing);
  const handler = new AtaAccessory({
    log: harness.log,
    api: harness.api,
    accessory: harness.accessory,
    client: harness.client,
    config,
    unit,
    refresh: harness.refresh,
  });
  const { Characteristic: C, Service: S } = harness.api.hap;
  const heaterCooler = required(harness.accessory.getService(S.HeaterCooler));
  const fan = harness.accessory.getService(S.Fanv2);
  const standby = harness.accessory.getServiceById(S.Switch, "standby");
  const calls = () => harness.client.calls.map((call) => [call.method, ...call.args]);
  const bursts = () => new Set(harness.client.calls.map((call) => call.burst)).size;
  return { ...harness, handler, C, S, heaterCooler, fan, standby, calls, bursts };
};

const required = (service: Service | undefined): Service => {
  assert.ok(service, "service exists");
  return service;
};

/** Lets the post-write refresh run, which HAP's own value assignment would otherwise mask. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Writes the fan speed slider and lets it stay still; needs mocked setTimeout. */
const writeSlider = async (
  t: TestContext,
  characteristic: Characteristic,
  value: CharacteristicValue,
): Promise<void> => {
  const write = writeCharacteristic(characteristic, value);
  await settle();
  t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
  await write;
};

describe("ATA accessory information and names", () => {
  test("AccessoryInformation identifies the unit", () => {
    const { accessory, S, C } = setup(ataUnit({ id: "unit-42" }));
    const info = required(accessory.getService(S.AccessoryInformation));

    assert.equal(info.getCharacteristic(C.Manufacturer).value, "Mitsubishi Electric");
    assert.equal(info.getCharacteristic(C.Model).value, "Air-to-Air");
    assert.equal(info.getCharacteristic(C.SerialNumber).value, "unit-42");
  });

  test("secondary services get a HomeKit-safe Name and ConfiguredName", () => {
    const { fan, standby, heaterCooler, C, warnings } = setup(ataUnit({ name: "Living Room A/C #1" }));

    assert.equal(heaterCooler.getCharacteristic(C.Name).value, "Living Room A/C 1");
    assert.equal(required(fan).getCharacteristic(C.Name).value, "Living Room A/C 1 Fan");
    assert.equal(required(fan).getCharacteristic(C.ConfiguredName).value, "Living Room A/C 1 Fan");
    assert.equal(required(standby).getCharacteristic(C.ConfiguredName).value, "Living Room A/C 1 Standby");
    assert.deepEqual(warnings, []);
  });

  test("a ConfiguredName the user changed survives a restart", () => {
    const first = setup();
    required(first.fan).getCharacteristic(first.C.ConfiguredName).updateValue("Bedroom Fan");

    const second = setup(ataUnit(), testConfig(), first);

    assert.equal(required(second.fan).getCharacteristic(second.C.ConfiguredName).value, "Bedroom Fan");
  });
});

describe("ATA HeaterCooler ranges and modes", () => {
  test("threshold props cover the modes that show them, with the capability step", () => {
    const capabilities = ataCapabilities({
      minTempHeat: 10,
      maxTempHeat: 28,
      minTempCoolDry: 19,
      maxTempCoolDry: 31,
      minTempAutomatic: 17,
      maxTempAutomatic: 29,
      hasHalfDegreeIncrements: false,
    });
    const { heaterCooler, C, warnings } = setup(ataUnit({ capabilities }));

    const heating = heaterCooler.getCharacteristic(C.HeatingThresholdTemperature).props;
    const cooling = heaterCooler.getCharacteristic(C.CoolingThresholdTemperature).props;
    assert.deepEqual([heating.minValue, heating.maxValue, heating.minStep], [10, 29, 1]);
    assert.deepEqual([cooling.minValue, cooling.maxValue, cooling.minStep], [17, 31, 1]);
    assert.deepEqual(warnings, []);
  });

  test("half-degree units get a 0.5 step", () => {
    const { heaterCooler, C } = setup();

    assert.equal(heaterCooler.getCharacteristic(C.HeatingThresholdTemperature).props.minStep, 0.5);
    assert.equal(heaterCooler.getCharacteristic(C.CoolingThresholdTemperature).props.minStep, 0.5);
  });

  test("target states are limited to the unit's modes", () => {
    const { C } = setup();
    const cases: Array<[heat: boolean, cool: boolean, auto: boolean, expected: number[]]> = [
      [true, true, true, [C.TargetHeaterCoolerState.HEAT, C.TargetHeaterCoolerState.COOL, C.TargetHeaterCoolerState.AUTO]],
      [false, true, false, [C.TargetHeaterCoolerState.COOL]],
      [true, true, false, [C.TargetHeaterCoolerState.HEAT, C.TargetHeaterCoolerState.COOL]],
    ];
    for (const [heat, cool, auto, expected] of cases) {
      const capabilities = ataCapabilities({
        hasHeatOperationMode: heat,
        hasCoolOperationMode: cool,
        hasAutoOperationMode: auto,
      });
      const { heaterCooler, warnings } = setup(ataUnit({ operationMode: "Cool", capabilities }));
      const target = heaterCooler.getCharacteristic(C.TargetHeaterCoolerState);
      assert.deepEqual(target.props.validValues, expected);
      assert.equal(target.value, C.TargetHeaterCoolerState.COOL);
      assert.deepEqual(warnings, []);
    }
  });

  test("the current state is inferred from the room and target temperature", async () => {
    const { heaterCooler, handler, C } = setup(ataUnit({ operationMode: "Heat", roomTemperature: 19, setTemperature: 21 }));
    const current = heaterCooler.getCharacteristic(C.CurrentHeaterCoolerState);
    assert.equal(await readCharacteristic(current), C.CurrentHeaterCoolerState.HEATING);

    handler.update(ataUnit({ operationMode: "Heat", roomTemperature: 21.5, setTemperature: 21 }), Date.now());
    assert.equal(await readCharacteristic(current), C.CurrentHeaterCoolerState.IDLE);

    handler.update(ataUnit({ operationMode: "Cool", roomTemperature: 25, setTemperature: 22 }), Date.now());
    assert.equal(await readCharacteristic(current), C.CurrentHeaterCoolerState.COOLING);

    handler.update(ataUnit({ power: false }), Date.now());
    assert.equal(await readCharacteristic(current), C.CurrentHeaterCoolerState.INACTIVE);
  });

  test("a missing room temperature keeps the last known value", async () => {
    const { heaterCooler, handler, C } = setup(ataUnit({ roomTemperature: 20.5 }));

    handler.update(ataUnit({ roomTemperature: null }), Date.now());

    assert.equal(await readCharacteristic(heaterCooler.getCharacteristic(C.CurrentTemperature)), 20.5);
  });
});

describe("ATA writes", () => {
  test("power-on passes the current mode; power-off sends power only", async () => {
    const { heaterCooler, C, calls } = setup(ataUnit({ power: false, operationMode: "Cool" }));
    const active = heaterCooler.getCharacteristic(C.Active);

    await writeCharacteristic(active, C.Active.ACTIVE);
    await writeCharacteristic(active, C.Active.INACTIVE);

    assert.deepEqual(calls(), [
      ["setAtaPower", "ata-1", true, "Cool"],
      ["setAtaPower", "ata-1", false, undefined],
    ]);
  });

  test("a mode change sends the mode, and the current mode sends nothing", async () => {
    const { heaterCooler, C, calls, refresh } = setup(ataUnit({ operationMode: "Heat" }));
    const target = heaterCooler.getCharacteristic(C.TargetHeaterCoolerState);

    await writeCharacteristic(target, C.TargetHeaterCoolerState.HEAT);
    assert.deepEqual(calls(), []);
    assert.equal(refresh.requests, 0);

    await writeCharacteristic(target, C.TargetHeaterCoolerState.COOL);
    assert.deepEqual(calls(), [["setAtaMode", "ata-1", "Cool"]]);
  });

  test("'heat to 22' from off sends power with the new mode and the setpoint together", async () => {
    const { heaterCooler, C, calls, bursts } = setup(ataUnit({ power: false, operationMode: "Cool" }));

    await Promise.all([
      writeCharacteristic(heaterCooler.getCharacteristic(C.Active), C.Active.ACTIVE),
      writeCharacteristic(heaterCooler.getCharacteristic(C.TargetHeaterCoolerState), C.TargetHeaterCoolerState.HEAT),
      writeCharacteristic(heaterCooler.getCharacteristic(C.HeatingThresholdTemperature), 22),
    ]);

    assert.deepEqual(calls(), [
      ["setAtaPower", "ata-1", true, "Heat"],
      ["setAtaTemperature", "ata-1", 22],
    ]);
    assert.equal(bursts(), 1);
  });

  test("setpoints are rounded to the step and clamped to the current mode's range", async () => {
    const cases: Array<[mode: AtaUnit["operationMode"], threshold: "heating" | "cooling", value: number, expected: number]> = [
      ["Heat", "heating", 21.3, 21.5],
      ["Heat", "heating", 10.2, 10],
      ["Automatic", "heating", 12, 16],
      ["Cool", "cooling", 31.4, 31],
      ["Dry", "cooling", 17.8, 18],
    ];
    for (const [mode, threshold, value, expected] of cases) {
      const { heaterCooler, C, calls } = setup(ataUnit({ operationMode: mode }));
      const characteristic = heaterCooler.getCharacteristic(
        threshold === "heating" ? C.HeatingThresholdTemperature : C.CoolingThresholdTemperature,
      );

      await writeCharacteristic(characteristic, value);
      await settle();

      assert.deepEqual(calls(), [["setAtaTemperature", "ata-1", expected]], `${mode} ${value}`);
      assert.equal(characteristic.value, expected, `${mode} ${value} shown`);
    }
  });

  test("a threshold the current mode does not use sends nothing and snaps back", async () => {
    const { heaterCooler, C, calls } = setup(ataUnit({ operationMode: "Heat", setTemperature: 21 }));
    const cooling = heaterCooler.getCharacteristic(C.CoolingThresholdTemperature);

    await writeCharacteristic(cooling, 26);
    await settle();

    assert.deepEqual(calls(), []);
    assert.equal(cooling.value, 21);
  });

  test("Automatic sends one setpoint: the midpoint of both thresholds or the one sent", async () => {
    const both = setup(ataUnit({ operationMode: "Automatic" }));
    await Promise.all([
      writeCharacteristic(both.heaterCooler.getCharacteristic(both.C.HeatingThresholdTemperature), 20),
      writeCharacteristic(both.heaterCooler.getCharacteristic(both.C.CoolingThresholdTemperature), 25),
    ]);
    assert.deepEqual(both.calls(), [["setAtaTemperature", "ata-1", 22.5]]);

    const one = setup(ataUnit({ operationMode: "Automatic" }));
    await writeCharacteristic(one.heaterCooler.getCharacteristic(one.C.CoolingThresholdTemperature), 24);
    assert.deepEqual(one.calls(), [["setAtaTemperature", "ata-1", 24]]);
  });
});

describe("ATA write results", () => {
  test("a successful write updates state at once and asks for a refresh", async () => {
    const { heaterCooler, C, refresh } = setup(ataUnit({ operationMode: "Heat", roomTemperature: 25, setTemperature: 21 }));

    await writeCharacteristic(heaterCooler.getCharacteristic(C.TargetHeaterCoolerState), C.TargetHeaterCoolerState.COOL);

    assert.equal(heaterCooler.getCharacteristic(C.CurrentHeaterCoolerState).value, C.CurrentHeaterCoolerState.COOLING);
    assert.equal(refresh.requests, 1);
  });

  test("state fetched before the last successful write is ignored", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
    const { heaterCooler, handler, C } = setup(ataUnit({ power: false }));
    const active = heaterCooler.getCharacteristic(C.Active);

    await writeCharacteristic(active, C.Active.ACTIVE);
    handler.update(ataUnit({ power: false }), 9_999);
    assert.equal(active.value, C.Active.ACTIVE);

    handler.update(ataUnit({ power: false }), 10_000);
    assert.equal(active.value, C.Active.INACTIVE);
  });

  test("a failed write reports No Response and changes nothing", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
    const { heaterCooler, handler, C, api, client, refresh, logEntries } = setup(ataUnit({ operationMode: "Heat" }));
    const target = heaterCooler.getCharacteristic(C.TargetHeaterCoolerState);
    client.failure = new Error("cloud down");

    const status = await hapStatusOf(writeCharacteristic(target, C.TargetHeaterCoolerState.COOL));
    await settle();

    assert.equal(status, api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.equal(target.value, C.TargetHeaterCoolerState.HEAT);
    assert.equal(refresh.requests, 0);
    assert.ok(logEntries.some((entry) => entry.level === "error" && entry.message.includes("cloud down")));

    handler.update(ataUnit({ operationMode: "Cool" }), 9_000);
    assert.equal(target.value, C.TargetHeaterCoolerState.COOL);
  });
});

describe("ATA reachability", () => {
  test("an unreachable unit answers No Response; AccessoryInformation stays readable", async () => {
    const { handler, accessory, heaterCooler, fan, standby, S, C, api, calls } = setup();
    const failure = api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
    const characteristics = [
      heaterCooler.getCharacteristic(C.Active),
      heaterCooler.getCharacteristic(C.CurrentTemperature),
      heaterCooler.getCharacteristic(C.HeatingThresholdTemperature),
      required(fan).getCharacteristic(C.RotationSpeed),
      required(standby).getCharacteristic(C.On),
    ];

    handler.setReachable(false);
    for (const characteristic of characteristics) {
      assert.equal(await hapStatusOf(readCharacteristic(characteristic)), failure, characteristic.displayName);
    }
    assert.equal(await hapStatusOf(writeCharacteristic(heaterCooler.getCharacteristic(C.Active), 0)), failure);
    assert.equal(await hapStatusOf(writeCharacteristic(required(standby).getCharacteristic(C.On), true)), failure);
    const info = required(accessory.getService(S.AccessoryInformation));
    assert.equal(await readCharacteristic(info.getCharacteristic(C.Manufacturer)), "Mitsubishi Electric");
    assert.deepEqual(calls(), []);

    handler.setReachable(true);
    assert.equal(await readCharacteristic(heaterCooler.getCharacteristic(C.Active)), C.Active.ACTIVE);
    await writeCharacteristic(required(standby).getCharacteristic(C.On), true);
    assert.deepEqual(calls(), [["setAtaStandby", "ata-1", true]]);
  });
});

describe("ATA fan", () => {
  test("RotationSpeed has one step per real speed", () => {
    const { fan, C } = setup(ataUnit({ setFanSpeed: "Two", capabilities: ataCapabilities({ numberOfFanSpeeds: 3 }) }));
    const speed = required(fan).getCharacteristic(C.RotationSpeed);

    assert.equal(speed.props.minStep, 100 / 3);
    assert.equal(speed.value, 200 / 3);
  });

  test("RotationSpeed maps only to the unit's numbered speeds", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { fan, C, calls } = setup(ataUnit({ capabilities: ataCapabilities({ numberOfFanSpeeds: 3 }) }));
    const speed = required(fan).getCharacteristic(C.RotationSpeed);

    await writeSlider(t, speed, 100 / 3);
    await writeSlider(t, speed, 100);

    assert.deepEqual(calls(), [
      ["setAtaFanSpeed", "ata-1", "One"],
      ["setAtaFanSpeed", "ata-1", "Three"],
    ]);
  });

  test("with automatic fan speed, 0 % and fan off set Auto without turning the AC off", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const cases: Array<[power: boolean, speed: AtaFanSpeed, write: "active" | "speed", value: number, expected: unknown[][]]> = [
      [true, "Three", "active", 0, [["setAtaFanSpeed", "ata-1", "Auto"]]],
      [true, "Auto", "active", 1, [["setAtaFanSpeed", "ata-1", "Three"]]],
      [false, "Three", "active", 1, [["setAtaPower", "ata-1", true, "Cool"]]],
      [false, "Auto", "active", 1, [["setAtaPower", "ata-1", true, "Cool"], ["setAtaFanSpeed", "ata-1", "Three"]]],
      [true, "Three", "speed", 0, [["setAtaFanSpeed", "ata-1", "Auto"]]],
      [true, "Auto", "speed", 20, [["setAtaFanSpeed", "ata-1", "One"]]],
      [false, "Auto", "speed", 40, [["setAtaPower", "ata-1", true, "Cool"], ["setAtaFanSpeed", "ata-1", "Two"]]],
      [true, "Three", "speed", 40, [["setAtaFanSpeed", "ata-1", "Two"]]],
    ];
    for (const [power, setFanSpeed, write, value, expected] of cases) {
      const { fan, C, calls, bursts } = setup(ataUnit({ power, operationMode: "Cool", setFanSpeed }));
      if (write === "active") {
        await writeCharacteristic(required(fan).getCharacteristic(C.Active), value);
      } else {
        await writeSlider(t, required(fan).getCharacteristic(C.RotationSpeed), value);
      }

      assert.deepEqual(calls(), expected, `${power} ${setFanSpeed} ${write} ${value}`);
      assert.equal(bursts(), 1);
    }
  });

  test("without automatic fan speed, fan power is unit power", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const capabilities = ataCapabilities({ hasAutomaticFanSpeed: false });
    const cases: Array<[power: boolean, write: "active" | "speed", value: number, expected: unknown[][]]> = [
      [true, "active", 0, [["setAtaPower", "ata-1", false, undefined]]],
      [false, "active", 1, [["setAtaPower", "ata-1", true, "Cool"]]],
      [true, "speed", 0, [["setAtaPower", "ata-1", false, undefined]]],
      [false, "speed", 40, [["setAtaPower", "ata-1", true, "Cool"], ["setAtaFanSpeed", "ata-1", "Two"]]],
      [true, "speed", 40, [["setAtaFanSpeed", "ata-1", "Two"]]],
    ];
    for (const [power, write, value, expected] of cases) {
      const { fan, C, calls, bursts } = setup(ataUnit({ power, operationMode: "Cool", capabilities }));
      if (write === "active") {
        await writeCharacteristic(required(fan).getCharacteristic(C.Active), value);
      } else {
        await writeSlider(t, required(fan).getCharacteristic(C.RotationSpeed), value);
      }

      assert.deepEqual(calls(), expected, `${power} ${write} ${value}`);
      assert.equal(bursts(), 1);
    }
  });

  test("a slider drag sends only the speed where the slider stops", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { fan, C, calls } = setup();
    const speed = required(fan).getCharacteristic(C.RotationSpeed);

    const writes: Array<Promise<void>> = [];
    for (const percent of [20, 60, 100]) {
      writes.push(writeCharacteristic(speed, percent));
      await settle();
      t.mock.timers.tick(200);
    }
    await settle();
    assert.deepEqual(calls(), [], "nothing is sent while the slider moves");

    t.mock.timers.tick(FAN_SLIDER_QUIET_MS - 200);
    await Promise.all(writes);
    assert.deepEqual(calls(), [["setAtaFanSpeed", "ata-1", "Five"]]);
  });

  test("dragging the slider through 0 % and back up keeps the AC on", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { fan, C, calls } = setup();
    const speed = required(fan).getCharacteristic(C.RotationSpeed);

    const writes = [writeCharacteristic(speed, 0)];
    await settle();
    t.mock.timers.tick(100);
    writes.push(writeCharacteristic(speed, 60));
    await settle();
    t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
    await Promise.all(writes);

    assert.deepEqual(calls(), [["setAtaFanSpeed", "ata-1", "Three"]]);
  });

  test("a long slider drag still sends within 1 s of its first move", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
    const { fan, C, calls } = setup();
    const speed = required(fan).getCharacteristic(C.RotationSpeed);

    const writes: Array<Promise<void>> = [];
    for (const percent of [20, 40, 60, 80, 100]) {
      writes.push(writeCharacteristic(speed, percent));
      await settle();
      t.mock.timers.tick(200);
    }
    await settle();

    assert.deepEqual(calls(), [["setAtaFanSpeed", "ata-1", "Five"]], "sent 1 s after the first move");
    await Promise.all(writes);
  });

  test("Auto is offered only when the unit has an automatic fan speed", () => {
    const withAuto = setup();
    assert.deepEqual(required(withAuto.fan).getCharacteristic(withAuto.C.TargetFanState).props.validValues, [
      withAuto.C.TargetFanState.MANUAL,
      withAuto.C.TargetFanState.AUTO,
    ]);

    const withoutAuto = setup(ataUnit({ setFanSpeed: "Auto", capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }));
    const target = required(withoutAuto.fan).getCharacteristic(withoutAuto.C.TargetFanState);
    assert.deepEqual(target.props.validValues, [withoutAuto.C.TargetFanState.MANUAL]);
    assert.equal(target.value, withoutAuto.C.TargetFanState.MANUAL);
  });

  test("in Auto, the fan tile shows inactive at 0 % and resumes the last manual speed", async () => {
    const { heaterCooler, fan, handler, C, calls } = setup(ataUnit({ setFanSpeed: "Four" }));
    const fanService = required(fan);
    handler.update(ataUnit({ setFanSpeed: "Auto" }), Date.now());

    assert.equal(heaterCooler.getCharacteristic(C.Active).value, C.Active.ACTIVE);
    assert.equal(fanService.getCharacteristic(C.Active).value, C.Active.INACTIVE);
    assert.equal(fanService.getCharacteristic(C.TargetFanState).value, C.TargetFanState.AUTO);
    assert.equal(fanService.getCharacteristic(C.RotationSpeed).value, 0);

    await writeCharacteristic(fanService.getCharacteristic(C.Active), C.Active.ACTIVE);
    assert.equal(fanService.getCharacteristic(C.Active).value, C.Active.ACTIVE);
    assert.equal(fanService.getCharacteristic(C.RotationSpeed).value, 80);

    await writeCharacteristic(fanService.getCharacteristic(C.Active), C.Active.INACTIVE);
    assert.equal(heaterCooler.getCharacteristic(C.Active).value, C.Active.ACTIVE);
    assert.equal(fanService.getCharacteristic(C.Active).value, C.Active.INACTIVE);
    assert.equal(fanService.getCharacteristic(C.RotationSpeed).value, 0);

    await writeCharacteristic(fanService.getCharacteristic(C.TargetFanState), C.TargetFanState.MANUAL);
    await writeCharacteristic(fanService.getCharacteristic(C.TargetFanState), C.TargetFanState.AUTO);
    assert.deepEqual(calls(), [
      ["setAtaFanSpeed", "ata-1", "Four"],
      ["setAtaFanSpeed", "ata-1", "Auto"],
      ["setAtaFanSpeed", "ata-1", "Four"],
      ["setAtaFanSpeed", "ata-1", "Auto"],
    ]);
  });

  test("SwingMode switches the vertical vane between Swing and Auto", async () => {
    const { fan, C, calls } = setup();
    const swing = required(fan).getCharacteristic(C.SwingMode);

    await writeCharacteristic(swing, C.SwingMode.SWING_ENABLED);
    await writeCharacteristic(swing, C.SwingMode.SWING_DISABLED);

    assert.deepEqual(calls(), [
      ["setAtaVaneVertical", "ata-1", "Swing"],
      ["setAtaVaneVertical", "ata-1", "Auto"],
    ]);
  });
});

describe("ATA services that config or capabilities disable", () => {
  test("disabled services and SwingMode are removed from a cached accessory", () => {
    const first = setup();
    const { S, C } = first;
    assert.ok(first.fan?.testCharacteristic(C.SwingMode));
    assert.ok(first.standby);

    const cases: Array<[config: Partial<MelCloudHomeConfig>, unit: AtaUnit, fan: boolean, swing: boolean, standby: boolean]> = [
      [{ enableFan: false }, ataUnit(), false, false, true],
      [{}, ataUnit({ capabilities: ataCapabilities({ numberOfFanSpeeds: 0 }) }), false, false, true],
      [{ enableSwing: false }, ataUnit(), true, false, true],
      [{}, ataUnit({ capabilities: ataCapabilities({ hasSwing: false, hasAirDirection: false }) }), true, false, true],
      [{}, ataUnit({ capabilities: ataCapabilities({ hasAirDirection: false }) }), true, true, true],
      [{ enableStandby: false }, ataUnit(), true, true, false],
      [{}, ataUnit({ capabilities: ataCapabilities({ hasStandby: false }) }), true, true, false],
    ];
    for (const [config, unit, fan, swing, standby] of cases) {
      const cached = setup();
      const again = setup(unit, testConfig(config), cached);
      const label = JSON.stringify(config);

      assert.equal(again.accessory.services.filter((service) => service.UUID === S.Fanv2.UUID).length, fan ? 1 : 0, label);
      assert.equal(again.fan?.testCharacteristic(C.SwingMode) ?? false, swing, label);
      assert.equal(again.accessory.services.filter((service) => service.UUID === S.Switch.UUID).length, standby ? 1 : 0, label);
    }
  });

  test("an existing fan service keeps its identity, so its HomeKit tile survives", () => {
    const harness = createAccessoryHarness("ata-1");
    const existingFan = harness.accessory.addService(harness.api.hap.Service.Fanv2, "Living Room Fan");

    const { accessory, S, fan } = setup(ataUnit(), testConfig(), harness);

    assert.equal(accessory.services.filter((service) => service.UUID === S.Fanv2.UUID).length, 1);
    assert.equal(fan, existingFan);
  });
});

describe("ATA writes that overlap a slow request", () => {
  test("an action made while the previous one is still being sent is planned against its result", async () => {
    const { heaterCooler, C, client, calls } = setup(ataUnit({ operationMode: "Heat" }));
    const release = client.hold();
    const target = heaterCooler.getCharacteristic(C.TargetHeaterCoolerState);

    const cool = writeCharacteristic(target, C.TargetHeaterCoolerState.COOL);
    await settle();
    const heat = writeCharacteristic(target, C.TargetHeaterCoolerState.HEAT);
    await settle();
    assert.deepEqual(calls(), [["setAtaMode", "ata-1", "Cool"]], "the second action waits");

    release();
    await Promise.all([cool, heat]);
    assert.deepEqual(calls(), [
      ["setAtaMode", "ata-1", "Cool"],
      ["setAtaMode", "ata-1", "Heat"],
    ]);
  });

  test("a slider move made while an earlier write is running still waits for the slider to be still", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    const { heaterCooler, fan, C, client, calls } = setup();
    const release = client.hold();
    const mode = writeCharacteristic(
      heaterCooler.getCharacteristic(C.TargetHeaterCoolerState),
      C.TargetHeaterCoolerState.COOL,
    );
    await settle();
    const speed = required(fan).getCharacteristic(C.RotationSpeed);

    const first = writeCharacteristic(speed, 20);
    await settle();
    t.mock.timers.tick(600);
    const second = writeCharacteristic(speed, 60);
    await settle();
    t.mock.timers.tick(100);
    release();
    await mode;
    await settle();
    assert.deepEqual(calls(), [["setAtaMode", "ata-1", "Cool"]], "the slider moved 100 ms ago");

    t.mock.timers.tick(300);
    await Promise.all([first, second]);
    assert.deepEqual(calls(), [
      ["setAtaMode", "ata-1", "Cool"],
      ["setAtaFanSpeed", "ata-1", "Three"],
    ]);
  });

  test("in one pending batch, the later of fan off and a slider move wins", async (t) => {
    const cases: Array<[first: "off" | "slider", expected: unknown[][]]> = [
      ["off", [["setAtaFanSpeed", "ata-1", "Three"]]],
      ["slider", [["setAtaFanSpeed", "ata-1", "Auto"]]],
    ];
    for (const [first, expected] of cases) {
      await t.test(`${first} first`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
        const { heaterCooler, fan, C, client, calls } = setup();
        const fanService = required(fan);
        const off = () => writeCharacteristic(fanService.getCharacteristic(C.Active), C.Active.INACTIVE);
        const slider = () => writeCharacteristic(fanService.getCharacteristic(C.RotationSpeed), 60);
        const release = client.hold();
        const mode = writeCharacteristic(
          heaterCooler.getCharacteristic(C.TargetHeaterCoolerState),
          C.TargetHeaterCoolerState.COOL,
        );
        await settle();

        const writes = [first === "off" ? off() : slider()];
        await settle();
        t.mock.timers.tick(100);
        writes.push(first === "off" ? slider() : off());
        await settle();
        release();
        await mode;
        t.mock.timers.tick(1_000);
        await Promise.all(writes);

        assert.deepEqual(calls(), [["setAtaMode", "ata-1", "Cool"], ...expected]);
      });
    }
  });

  test("in one HomeKit write, HeaterCooler Active decides AC power alongside fan writes", async (t) => {
    for (const order of ["active first", "fan first"] as const) {
      await t.test(`off + speed (${order})`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
        const { heaterCooler, fan, C, calls } = setup();
        const off = () => writeCharacteristic(heaterCooler.getCharacteristic(C.Active), C.Active.INACTIVE);
        const speed = () => writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 60);

        const writes = order === "active first" ? [off(), speed()] : [speed(), off()];
        await settle();
        t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
        await Promise.all(writes);

        assert.deepEqual(calls(), [["setAtaPower", "ata-1", false, undefined]]);
      });

      await t.test(`off + fan off (${order})`, async () => {
        const { heaterCooler, fan, C, calls } = setup();
        const acOff = () => writeCharacteristic(heaterCooler.getCharacteristic(C.Active), C.Active.INACTIVE);
        const fanOff = () => writeCharacteristic(required(fan).getCharacteristic(C.Active), C.Active.INACTIVE);

        await Promise.all(order === "active first" ? [acOff(), fanOff()] : [fanOff(), acOff()]);

        assert.deepEqual(calls(), [["setAtaPower", "ata-1", false, undefined]]);
      });

      await t.test(`on + fan off (${order})`, async () => {
        const { heaterCooler, fan, C, calls, bursts } = setup(ataUnit({ power: false, operationMode: "Heat" }));
        const acOn = () => writeCharacteristic(heaterCooler.getCharacteristic(C.Active), C.Active.ACTIVE);
        const fanOff = () => writeCharacteristic(required(fan).getCharacteristic(C.Active), C.Active.INACTIVE);

        await Promise.all(order === "active first" ? [acOn(), fanOff()] : [fanOff(), acOn()]);

        assert.deepEqual(calls(), [
          ["setAtaPower", "ata-1", true, "Heat"],
          ["setAtaFanSpeed", "ata-1", "Auto"],
        ]);
        assert.equal(bursts(), 1);
      });
    }
  });

  test("in one HomeKit write, an explicit Auto wins over a slider position, whatever the order", async (t) => {
    for (const order of ["auto first", "speed first"] as const) {
      for (const power of [true, false]) {
        for (const percent of [0, 60]) {
          await t.test(`${order}, unit ${power ? "on" : "off"}, slider ${percent} %`, async (t) => {
            t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
            const { fan, C, calls } = setup(ataUnit({ power }));
            const fanService = required(fan);
            const auto = () =>
              writeCharacteristic(fanService.getCharacteristic(C.TargetFanState), C.TargetFanState.AUTO);
            const speed = () => writeCharacteristic(fanService.getCharacteristic(C.RotationSpeed), percent);

            const writes = order === "auto first" ? [auto(), speed()] : [speed(), auto()];
            await settle();
            t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
            await Promise.all(writes);

            assert.deepEqual(calls(), [["setAtaFanSpeed", "ata-1", "Auto"]]);
          });
        }
      }
    }
  });

  test("the result of one HomeKit write never depends on the order of its fan characteristics", async (t) => {
    type FanWrite = { kind: "active" | "mode" | "speed"; value: number };
    const values: Record<FanWrite["kind"], number[]> = { active: [0, 1], mode: [0, 1], speed: [0, 60] };
    const kindSets: Array<Array<FanWrite["kind"]>> = [
      ["active", "mode"],
      ["active", "speed"],
      ["mode", "speed"],
      ["active", "mode", "speed"],
    ];
    const assignments = (kinds: Array<FanWrite["kind"]>): FanWrite[][] =>
      kinds.reduce<FanWrite[][]>(
        (sets, kind) => sets.flatMap((set) => values[kind].map((value) => [...set, { kind, value }])),
        [[]],
      );
    const permutations = (items: FanWrite[]): FanWrite[][] =>
      items.length <= 1
        ? [items]
        : items.flatMap((item, index) =>
            permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]),
          );

    const run = async (unit: AtaUnit, writes: FanWrite[]): Promise<unknown[][]> => {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
      const { fan, C, calls } = setup(unit);
      const fanService = required(fan);
      const characteristic = {
        active: fanService.getCharacteristic(C.Active),
        mode: fanService.getCharacteristic(C.TargetFanState),
        speed: fanService.getCharacteristic(C.RotationSpeed),
      };
      const pending = writes.map((write) => writeCharacteristic(characteristic[write.kind], write.value));
      await settle();
      t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
      await Promise.all(pending);
      return calls();
    };

    for (const unit of [
      ataUnit({ power: true, setFanSpeed: "Three" }),
      ataUnit({ power: true, setFanSpeed: "Auto" }),
      ataUnit({ power: false, setFanSpeed: "Three" }),
      ataUnit({ power: false, setFanSpeed: "Auto" }),
      ataUnit({ power: true, setFanSpeed: "Three", capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }),
      ataUnit({ power: false, setFanSpeed: "Three", capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }),
    ]) {
      for (const kinds of kindSets) {
        for (const assignment of assignments(kinds)) {
          const [first, ...others] = permutations(assignment);
          assert.ok(first);
          const expected = await run(unit, first);
          for (const order of others) {
            assert.deepEqual(
              await run(unit, order),
              expected,
              `power ${unit.power}, fan ${unit.setFanSpeed}: ${JSON.stringify(order)} vs ${JSON.stringify(first)}`,
            );
          }
        }
      }
    }
  });

  test("a later write with Manual and a speed replaces an earlier fan off", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    const { heaterCooler, fan, C, client, calls } = setup();
    const fanService = required(fan);
    const release = client.hold();
    const mode = writeCharacteristic(
      heaterCooler.getCharacteristic(C.TargetHeaterCoolerState),
      C.TargetHeaterCoolerState.COOL,
    );
    await settle();

    const writes = [writeCharacteristic(fanService.getCharacteristic(C.Active), C.Active.INACTIVE)];
    await settle();
    t.mock.timers.tick(100);
    writes.push(
      writeCharacteristic(fanService.getCharacteristic(C.TargetFanState), C.TargetFanState.MANUAL),
      writeCharacteristic(fanService.getCharacteristic(C.RotationSpeed), 60),
    );
    await settle();
    release();
    await mode;
    t.mock.timers.tick(1_000);
    await Promise.all(writes);

    assert.deepEqual(calls(), [
      ["setAtaMode", "ata-1", "Cool"],
      ["setAtaFanSpeed", "ata-1", "Three"],
    ]);
  });

  test("Auto after the slider went to 0 % sends Auto and keeps the AC on", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    const { heaterCooler, fan, C, client, calls } = setup();
    const fanService = required(fan);
    const release = client.hold();
    const mode = writeCharacteristic(
      heaterCooler.getCharacteristic(C.TargetHeaterCoolerState),
      C.TargetHeaterCoolerState.COOL,
    );
    await settle();

    const writes = [writeCharacteristic(fanService.getCharacteristic(C.RotationSpeed), 0)];
    await settle();
    t.mock.timers.tick(100);
    writes.push(writeCharacteristic(fanService.getCharacteristic(C.TargetFanState), C.TargetFanState.AUTO));
    await settle();
    release();
    await mode;
    t.mock.timers.tick(1_000);
    await Promise.all(writes);

    assert.deepEqual(calls(), [
      ["setAtaMode", "ata-1", "Cool"],
      ["setAtaFanSpeed", "ata-1", "Auto"],
    ]);
  });

  test("in one pending batch, the later of Auto and a slider move wins", async (t) => {
    const cases: Array<[first: "auto" | "slider", expected: AtaFanSpeed]> = [
      ["auto", "Three"],
      ["slider", "Auto"],
    ];
    for (const [first, expected] of cases) {
      await t.test(`${first} first`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
        const { heaterCooler, fan, C, client, calls } = setup(ataUnit({ setFanSpeed: "Two" }));
        const fanService = required(fan);
        const auto = () =>
          writeCharacteristic(fanService.getCharacteristic(C.TargetFanState), C.TargetFanState.AUTO);
        const slider = () => writeCharacteristic(fanService.getCharacteristic(C.RotationSpeed), 60);
        const release = client.hold();
        const mode = writeCharacteristic(
          heaterCooler.getCharacteristic(C.TargetHeaterCoolerState),
          C.TargetHeaterCoolerState.COOL,
        );
        await settle();

        const writes = [first === "auto" ? auto() : slider()];
        await settle();
        t.mock.timers.tick(100);
        writes.push(first === "auto" ? slider() : auto());
        await settle();
        release();
        await mode;
        t.mock.timers.tick(1_000);
        await Promise.all(writes);

        assert.deepEqual(calls(), [
          ["setAtaMode", "ata-1", "Cool"],
          ["setAtaFanSpeed", "ata-1", expected],
        ]);
      });
    }
  });

  test("a poll that lands during a power-on cannot leave a different mode than the one sent", async () => {
    const { heaterCooler, handler, C, client, calls } = setup(ataUnit({ power: false, operationMode: "Heat" }));
    const release = client.hold();

    const write = writeCharacteristic(heaterCooler.getCharacteristic(C.Active), C.Active.ACTIVE);
    await settle();
    assert.deepEqual(calls(), [["setAtaPower", "ata-1", true, "Heat"]]);
    handler.update(ataUnit({ power: false, operationMode: "Cool" }), Date.now());
    release();
    await write;
    await settle();

    assert.equal(
      heaterCooler.getCharacteristic(C.TargetHeaterCoolerState).value,
      C.TargetHeaterCoolerState.HEAT,
    );
  });

  test(
    "an action stuck behind a slow one fails at its deadline, and a later action gets its own",
    { timeout: 5_000 },
    async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
      const { heaterCooler, C, api, client, calls } = setup(ataUnit({ operationMode: "Heat" }));
      const release = client.hold();
      const target = heaterCooler.getCharacteristic(C.TargetHeaterCoolerState);

      const cool = writeCharacteristic(target, C.TargetHeaterCoolerState.COOL);
      await settle();
      const stuck = hapStatusOf(writeCharacteristic(target, C.TargetHeaterCoolerState.HEAT));
      await settle();
      t.mock.timers.tick(MAX_PLAN_DELAY_MS + 1);
      assert.equal(
        await stuck,
        api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
        "fails at its deadline, while the first write is still being sent",
      );

      const fresh = writeCharacteristic(target, C.TargetHeaterCoolerState.HEAT);
      await settle();
      t.mock.timers.tick(200);
      release();
      await cool;
      await fresh;

      assert.deepEqual(calls(), [
        ["setAtaMode", "ata-1", "Cool"],
        ["setAtaMode", "ata-1", "Heat"],
      ]);
    },
  );
});


describe("fan review regressions", () => {
  test("Manual preserves an earlier slider command without Auto support", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    for (const percent of [0, 40]) {
      const { fan, C, calls } = setup(ataUnit({ capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }));
      const slider = writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), percent);
      await settle();
      const manual = writeCharacteristic(required(fan).getCharacteristic(C.TargetFanState), C.TargetFanState.MANUAL);
      await settle();
      t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
      await Promise.all([slider, manual]);
      assert.deepEqual(calls(), percent === 0
        ? [["setAtaPower", "ata-1", false, undefined]]
        : [["setAtaFanSpeed", "ata-1", "Two"]]);
    }
  });

  test("a later separate Auto selection survives queued climate power-off", async () => {
    const { heaterCooler, fan, C, client, calls } = setup();
    const release = client.hold();
    const mode = writeCharacteristic(heaterCooler.getCharacteristic(C.TargetHeaterCoolerState), C.TargetHeaterCoolerState.COOL);
    await settle();
    const off = writeCharacteristic(heaterCooler.getCharacteristic(C.Active), C.Active.INACTIVE);
    await settle();
    const auto = writeCharacteristic(required(fan).getCharacteristic(C.Active), C.Active.INACTIVE);
    await settle();
    release();
    await Promise.all([mode, off, auto]);
    assert.deepEqual(calls(), [
      ["setAtaMode", "ata-1", "Cool"],
      ["setAtaPower", "ata-1", false, undefined],
      ["setAtaFanSpeed", "ata-1", "Auto"],
    ]);
  });

  test("a refreshed capability changes Fan Off and allowed modes", async () => {
    const { handler, fan, C, calls } = setup();
    handler.update(ataUnit({ capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }), Date.now());
    assert.deepEqual(required(fan).getCharacteristic(C.TargetFanState).props.validValues, [C.TargetFanState.MANUAL]);
    await writeCharacteristic(required(fan).getCharacteristic(C.Active), C.Active.INACTIVE);
    assert.deepEqual(calls(), [["setAtaPower", "ata-1", false, undefined]]);
  });

  test("fan power-on with an unknown mode fails before sending anything", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    for (const slider of [false, true]) {
      const { fan, C, api, calls } = setup(ataUnit({ power: false, operationMode: null }));
      const result = hapStatusOf(writeCharacteristic(required(fan).getCharacteristic(slider ? C.RotationSpeed : C.Active), slider ? 40 : C.Active.ACTIVE));
      await settle();
      t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
      assert.equal(await result, api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      assert.deepEqual(calls(), []);
    }
  });
});


describe("complete fan write precedence", () => {
  test("Auto and a slider in a later write retain an earlier climate Off", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    for (const reverse of [false, true]) {
      const { heaterCooler, fan, C, client, calls } = setup();
      const release = client.hold();
      const mode = writeCharacteristic(heaterCooler.getCharacteristic(C.TargetHeaterCoolerState), C.TargetHeaterCoolerState.COOL);
      await settle();
      const off = writeCharacteristic(heaterCooler.getCharacteristic(C.Active), 0);
      await settle();
      const actions = [
        () => writeCharacteristic(required(fan).getCharacteristic(C.TargetFanState), C.TargetFanState.AUTO),
        () => writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 60),
      ];
      const writes = (reverse ? actions.reverse() : actions).map((action) => action());
      await settle();
      release();
      await mode;
      t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
      await Promise.all([off, ...writes]);
      assert.deepEqual(calls(), [["setAtaMode", "ata-1", "Cool"], ["setAtaPower", "ata-1", false, undefined], ["setAtaFanSpeed", "ata-1", "Auto"]]);
    }
  });

  test("explicit Manual or Fan On wins over zero in either characteristic order", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    for (const active of [false, true]) {
      for (const reverse of [false, true]) {
        const { fan, C, calls } = setup(ataUnit({ power: false, operationMode: "Cool", setFanSpeed: "Auto" }));
        const actions = [
          () => writeCharacteristic(required(fan).getCharacteristic(active ? C.Active : C.TargetFanState), active ? C.Active.ACTIVE : C.TargetFanState.MANUAL),
          () => writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 0),
        ];
        const writes = (reverse ? actions.reverse() : actions).map((action) => action());
        await settle();
        t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
        await Promise.all(writes);
        assert.deepEqual(calls(), [...(active ? [["setAtaPower", "ata-1", true, "Cool"]] : []), ["setAtaFanSpeed", "ata-1", "Three"]]);
      }
    }
  });

  test("Fan On preserves an earlier positive slider value", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { fan, C, calls } = setup(ataUnit({ setFanSpeed: "One" }));
    const slider = writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 60);
    await settle();
    const on = writeCharacteristic(required(fan).getCharacteristic(C.Active), 1);
    await settle();
    t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
    await Promise.all([slider, on]);
    assert.deepEqual(calls(), [["setAtaFanSpeed", "ata-1", "Three"]]);
  });

  test("loss of Auto during the quiet window rejects the action without turning off", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { handler, fan, C, api, calls } = setup();
    const result = hapStatusOf(writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 0));
    await settle();
    handler.update(ataUnit({ capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }), Date.now());
    t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
    assert.equal(await result, api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.deepEqual(calls(), []);
  });

  test("unchanged capability polls do not change characteristic configuration", (t) => {
    const { handler, fan, C } = setup();
    const props = t.mock.method(required(fan).getCharacteristic(C.TargetFanState), "setProps");
    handler.update(ataUnit(), Date.now());
    handler.update(ataUnit(), Date.now());
    assert.equal(props.mock.callCount(), 0);
    handler.update(ataUnit({ capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }), Date.now());
    assert.equal(props.mock.callCount(), 1);
  });
});


describe("ordered complete HomeKit writes", () => {
  test("Manual cannot revive a slider suppressed by climate Off in the same write", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { heaterCooler, fan, C, calls } = setup();
    const off = writeCharacteristic(heaterCooler.getCharacteristic(C.Active), 0);
    const slider = writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 60);
    await settle();
    const manual = writeCharacteristic(required(fan).getCharacteristic(C.TargetFanState), C.TargetFanState.MANUAL);
    await settle();
    t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
    await Promise.all([off, slider, manual]);
    assert.deepEqual(calls(), [["setAtaPower", "ata-1", false, undefined]]);
  });

  test("a separate Manual selection after queued climate Off is retained", async () => {
    const { heaterCooler, fan, C, client, calls } = setup(ataUnit({ setFanSpeed: "Auto" }));
    const release = client.hold();
    const mode = writeCharacteristic(heaterCooler.getCharacteristic(C.TargetHeaterCoolerState), C.TargetHeaterCoolerState.COOL);
    await settle();
    const off = writeCharacteristic(heaterCooler.getCharacteristic(C.Active), 0);
    await settle();
    const manual = writeCharacteristic(required(fan).getCharacteristic(C.TargetFanState), C.TargetFanState.MANUAL);
    await settle();
    release();
    await Promise.all([mode, off, manual]);
    assert.deepEqual(calls(), [["setAtaMode", "ata-1", "Cool"], ["setAtaPower", "ata-1", false, undefined], ["setAtaFanSpeed", "ata-1", "Three"]]);
  });

  test("without Auto, climate Off wins over Fan On in either handler order", async () => {
    for (const reverse of [false, true]) {
      const { heaterCooler, fan, C, calls } = setup(ataUnit({ capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }));
      const actions = [
        () => writeCharacteristic(heaterCooler.getCharacteristic(C.Active), 0),
        () => writeCharacteristic(required(fan).getCharacteristic(C.Active), 1),
      ];
      await Promise.all((reverse ? actions.reverse() : actions).map((action) => action()));
      assert.deepEqual(calls(), [["setAtaPower", "ata-1", false, undefined]]);
    }
  });

  test("a running unit with unknown mode still accepts a speed-only change", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { fan, C, calls } = setup(ataUnit({ power: true, operationMode: null }));
    await writeSlider(t, required(fan).getCharacteristic(C.RotationSpeed), 40);
    assert.deepEqual(calls(), [["setAtaFanSpeed", "ata-1", "Two"]]);
  });

  test("overflow rejects new actions while already accepted actions still complete", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { heaterCooler, fan, C, client, api } = setup();
    const release = client.hold();
    const mode = writeCharacteristic(heaterCooler.getCharacteristic(C.TargetHeaterCoolerState), C.TargetHeaterCoolerState.COOL);
    await settle();
    const writes: Array<Promise<void>> = [];
    for (let index = 0; index < 128; index += 1) {
      writes.push(writeCharacteristic(required(fan).getCharacteristic(C.Active), 0));
      await settle();
    }
    const overflow = await hapStatusOf(writeCharacteristic(required(fan).getCharacteristic(C.Active), 1));
    assert.equal(overflow, api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    release();
    await Promise.all([mode, ...writes]);
  });
});


describe("final slider position", () => {
  test("a drag ending at zero discards earlier slider power and speed", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    for (const hasAutomaticFanSpeed of [false, true]) {
      for (const operationMode of ["Cool", null] as const) {
        const { fan, C, calls } = setup(ataUnit({ power: false, operationMode, capabilities: ataCapabilities({ hasAutomaticFanSpeed }) }));
        const first = writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 60);
        await settle();
        const last = writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 0);
        await settle();
        t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
        await Promise.all([first, last]);
        assert.deepEqual(calls(), hasAutomaticFanSpeed
          ? [["setAtaFanSpeed", "ata-1", "Auto"]]
          : [["setAtaPower", "ata-1", false, undefined]]);
      }
    }
  });

  test("without Auto, Fan On preserves an unknown fan speed", async () => {
    const { fan, C, calls } = setup(ataUnit({ power: false, operationMode: "Cool", setFanSpeed: null, capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }));
    await writeCharacteristic(required(fan).getCharacteristic(C.Active), 1);
    assert.deepEqual(calls(), [["setAtaPower", "ata-1", true, "Cool"]]);
  });
});


test("Auto after a positive slider never retains its implied power-on", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const operationMode of ["Cool", null] as const) {
    const { fan, C, calls } = setup(ataUnit({ power: false, operationMode }));
    const slider = writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 60);
    await settle();
    const auto = writeCharacteristic(required(fan).getCharacteristic(C.TargetFanState), C.TargetFanState.AUTO);
    await settle();
    t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
    await Promise.all([slider, auto]);
    assert.deepEqual(calls(), [["setAtaFanSpeed", "ata-1", "Auto"]]);
  }
});

test("without Auto, a later Fan Off discards the pending slider speed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { fan, C, calls } = setup(ataUnit({ setFanSpeed: "One", capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }));
  const slider = writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 60);
  await settle();
  const off = writeCharacteristic(required(fan).getCharacteristic(C.Active), 0);
  await settle();
  t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
  await Promise.all([slider, off]);
  assert.deepEqual(calls(), [["setAtaPower", "ata-1", false, undefined]]);
});


test("paired fan drag writes cancel fan power but preserve independent climate power", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const operationMode of ["Cool", null] as const) {
    for (const climateOn of [false, true]) {
      if (climateOn && operationMode === null) {
        continue;
      }
      const { heaterCooler, fan, C, calls } = setup(ataUnit({ power: false, operationMode }));
      const writes = [
        writeCharacteristic(required(fan).getCharacteristic(C.Active), 1),
        writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 60),
      ];
      if (climateOn) {
        writes.push(writeCharacteristic(heaterCooler.getCharacteristic(C.Active), 1));
      }
      await settle();
      writes.push(writeCharacteristic(required(fan).getCharacteristic(C.Active), 0));
      writes.push(writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 0));
      await settle();
      t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
      await Promise.all(writes);
      assert.deepEqual(calls(), [...(climateOn ? [["setAtaPower", "ata-1", true, "Cool"]] : []), ["setAtaFanSpeed", "ata-1", "Auto"]]);
    }
  }
});


test("climate On overrides non-Auto Fan Off without cancelling an earlier slider", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const reverse of [false, true]) {
    const { heaterCooler, fan, C, calls } = setup(ataUnit({ setFanSpeed: "One", operationMode: "Cool", capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }));
    const slider = writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 60);
    await settle();
    const actions = [
      () => writeCharacteristic(heaterCooler.getCharacteristic(C.Active), 1),
      () => writeCharacteristic(required(fan).getCharacteristic(C.Active), 0),
    ];
    const writes = (reverse ? actions.reverse() : actions).map((action) => action());
    await settle();
    t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
    await Promise.all([slider, ...writes]);
    assert.deepEqual(calls(), [["setAtaPower", "ata-1", true, "Cool"], ["setAtaFanSpeed", "ata-1", "Three"]]);
  }
});


test("non-Auto Fan On sends an explicit power command even when cached power is on", async () => {
  const { fan, C, calls } = setup(ataUnit({ power: true, operationMode: "Cool", capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }));
  await writeCharacteristic(required(fan).getCharacteristic(C.Active), 1);
  assert.deepEqual(calls(), [["setAtaPower", "ata-1", true, "Cool"]]);
});

test("manual resume and slider props follow a reduced speed count", async () => {
  for (const remembered of ["Auto", "Five"] as const) {
    const { handler, fan, C, calls } = setup(ataUnit({ setFanSpeed: remembered }));
    handler.update(ataUnit({ setFanSpeed: "Auto", capabilities: ataCapabilities({ numberOfFanSpeeds: 2 }) }), Date.now());
    assert.equal(required(fan).getCharacteristic(C.RotationSpeed).props.minStep, 50);
    await writeCharacteristic(required(fan).getCharacteristic(C.Active), 1);
    assert.deepEqual(calls(), [["setAtaFanSpeed", "ata-1", "One"]]);
  }
});


test("manual resume rejects loss of every supported manual speed", async () => {
  const { handler, fan, C, api, calls } = setup(ataUnit({ setFanSpeed: "Auto" }));
  handler.update(ataUnit({ setFanSpeed: "Auto", capabilities: ataCapabilities({ numberOfFanSpeeds: 0 }) }), Date.now());
  const result = await hapStatusOf(writeCharacteristic(required(fan).getCharacteristic(C.Active), 1));
  assert.equal(result, api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.deepEqual(calls(), []);
});


test("Manual with a suppressed zero preserves an earlier speed and implied power", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { fan, C, calls } = setup(ataUnit({ power: false, operationMode: "Cool", setFanSpeed: "Auto" }));
  const slider = writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 80);
  await settle();
  const manual = writeCharacteristic(required(fan).getCharacteristic(C.TargetFanState), C.TargetFanState.MANUAL);
  const zero = writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 0);
  await settle();
  t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
  await Promise.all([slider, manual, zero]);
  assert.deepEqual(calls(), [["setAtaPower", "ata-1", true, "Cool"], ["setAtaFanSpeed", "ata-1", "Four"]]);
});

test("final Auto survives loss of manual speeds during a paired fan drag", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { handler, fan, C, calls } = setup(ataUnit({ power: false }));
  const writes = [writeCharacteristic(required(fan).getCharacteristic(C.Active), 1), writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 80)];
  await settle();
  writes.push(writeCharacteristic(required(fan).getCharacteristic(C.Active), 0), writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 0));
  await settle();
  handler.update(ataUnit({ power: false, capabilities: ataCapabilities({ numberOfFanSpeeds: 0 }) }), Date.now());
  t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
  await Promise.all(writes);
  assert.deepEqual(calls(), [["setAtaFanSpeed", "ata-1", "Auto"]]);
});


test("slider-only Auto clears a superseded manual-speed failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { handler, fan, C, calls } = setup(ataUnit({ power: false }));
  const writes = [writeCharacteristic(required(fan).getCharacteristic(C.Active), 1), writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 80)];
  await settle();
  writes.push(writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 0));
  await settle();
  handler.update(ataUnit({ power: false, capabilities: ataCapabilities({ numberOfFanSpeeds: 0 }) }), Date.now());
  t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
  await Promise.all(writes);
  assert.deepEqual(calls(), [["setAtaFanSpeed", "ata-1", "Auto"]]);
});

test("non-Auto climate On suppresses Fan Off and zero without cancelling an earlier speed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { heaterCooler, fan, C, calls } = setup(ataUnit({ setFanSpeed: "One", operationMode: "Cool", capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }));
  const slider = writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 80);
  await settle();
  const writes = [writeCharacteristic(heaterCooler.getCharacteristic(C.Active), 1), writeCharacteristic(required(fan).getCharacteristic(C.Active), 0), writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 0)];
  await settle();
  t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
  await Promise.all([slider, ...writes]);
  assert.deepEqual(calls(), [["setAtaPower", "ata-1", true, "Cool"], ["setAtaFanSpeed", "ata-1", "Four"]]);
});


test("later climate Off clears earlier Auto before checking withdrawn support", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { handler, heaterCooler, fan, C, calls } = setup();
  const writes = [writeCharacteristic(required(fan).getCharacteristic(C.Active), 0), writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 0)];
  await settle();
  writes.push(writeCharacteristic(heaterCooler.getCharacteristic(C.Active), 0));
  await settle();
  handler.update(ataUnit({ capabilities: ataCapabilities({ hasAutomaticFanSpeed: false }) }), Date.now());
  t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
  await Promise.all(writes);
  assert.deepEqual(calls(), [["setAtaPower", "ata-1", false, undefined]]);
});

test("fan metadata changes announce configuration, unchanged polls do not", () => {
  const { handler, fan } = setup();
  let events = 0;
  required(fan).on("service-configurationChange", () => { events += 1; });
  const changed = ataUnit({ capabilities: ataCapabilities({ numberOfFanSpeeds: 2, hasAutomaticFanSpeed: false }) });
  handler.update(changed, Date.now());
  assert.ok(events > 0);
  events = 0;
  handler.update(changed, Date.now());
  assert.equal(events, 0);
});


test("restored fan metadata changes are announced during handler construction", () => {
  const cached = setup();
  let events = 0;
  required(cached.fan).on("service-configurationChange", () => { events += 1; });
  const restored = setup(ataUnit({ capabilities: ataCapabilities({ numberOfFanSpeeds: 2, hasAutomaticFanSpeed: false }) }), testConfig(), cached);
  assert.equal(restored.fan, cached.fan);
  assert.ok(events > 0);
  assert.deepEqual(required(restored.fan).getCharacteristic(restored.C.TargetFanState).props.validValues, [restored.C.TargetFanState.MANUAL]);
  assert.equal(required(restored.fan).getCharacteristic(restored.C.RotationSpeed).props.minStep, 50);
});


test("the first positive speed count creates one working fan service", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { handler, accessory, S, C, calls } = setup(ataUnit({ capabilities: ataCapabilities({ numberOfFanSpeeds: 0 }) }));
  assert.equal(accessory.getService(S.Fanv2), undefined);
  const changed = ataUnit({ capabilities: ataCapabilities({ numberOfFanSpeeds: 2, hasSwing: false, hasAirDirection: false }) });
  handler.update(changed, Date.now());
  handler.update(changed, Date.now());
  assert.equal(accessory.services.filter((service) => service.UUID === S.Fanv2.UUID).length, 1);
  const fan = required(accessory.getService(S.Fanv2));
  assert.equal(fan.testCharacteristic(C.SwingMode), false);
  assert.equal(fan.getCharacteristic(C.RotationSpeed).props.minStep, 50);
  await writeSlider(t, fan.getCharacteristic(C.RotationSpeed), 100);
  assert.deepEqual(calls(), [["setAtaFanSpeed", "ata-1", "Two"]]);
});


test("a later slider preserves an earlier explicit On even when cached power is on", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const climate of [false, true]) {
    const { heaterCooler, fan, C, calls } = setup(ataUnit({ power: true, operationMode: "Cool", capabilities: ataCapabilities({ hasAutomaticFanSpeed: climate }) }));
    const writes = [writeCharacteristic((climate ? heaterCooler : required(fan)).getCharacteristic(C.Active), 1), writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 40)];
    await settle();
    writes.push(writeCharacteristic(required(fan).getCharacteristic(C.RotationSpeed), 60));
    await settle();
    t.mock.timers.tick(FAN_SLIDER_QUIET_MS);
    await Promise.all(writes);
    assert.deepEqual(calls(), [["setAtaPower", "ata-1", true, "Cool"], ["setAtaFanSpeed", "ata-1", "Three"]]);
  }
});
