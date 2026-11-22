import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PlatformAccessory, Service } from "homebridge";

import { hapStatusOf, readCharacteristic, writeCharacteristic } from "../testing/hap";
import type { TestHomebridgeApi } from "../testing/homebridge";
import { atwCapabilities, atwUnit, createAccessoryHarness, testConfig } from "../testing/units";
import type { AtwUnit, AtwZoneMode, MelCloudHomeConfig } from "../types";
import { AtwAccessory } from "./atw";

const setup = (
  unit: AtwUnit = atwUnit(),
  config: MelCloudHomeConfig = testConfig(),
  existing?: { api: TestHomebridgeApi; accessory: PlatformAccessory },
) => {
  const harness = createAccessoryHarness(unit.id, existing);
  const handler = new AtwAccessory({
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
  const hotWater = harness.accessory.getServiceById(S.Thermostat, "dhw");
  const priority = harness.accessory.getServiceById(S.Switch, "dhwPriority");
  const standby = harness.accessory.getServiceById(S.Switch, "standby");
  const calls = () => harness.client.calls.map((call) => [call.method, ...call.args]);
  const bursts = () => new Set(harness.client.calls.map((call) => call.burst)).size;
  return { ...harness, handler, C, S, heaterCooler, hotWater, priority, standby, calls, bursts };
};

const required = (service: Service | undefined): Service => {
  assert.ok(service, "service exists");
  return service;
};

/** Lets the post-write refresh run, which HAP's own value assignment would otherwise mask. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("ATW accessory information and names", () => {
  test("AccessoryInformation identifies the unit and secondary services get safe names", () => {
    const { accessory, hotWater, priority, S, C, warnings } = setup(atwUnit({ id: "hp-7", name: "Varmepumpe #1" }));
    const info = required(accessory.getService(S.AccessoryInformation));

    assert.equal(info.getCharacteristic(C.Manufacturer).value, "Mitsubishi Electric");
    assert.equal(info.getCharacteristic(C.Model).value, "Air-to-Water");
    assert.equal(info.getCharacteristic(C.SerialNumber).value, "hp-7");
    assert.equal(required(hotWater).getCharacteristic(C.ConfiguredName).value, "Varmepumpe 1 Hot Water");
    assert.equal(required(priority).getCharacteristic(C.Name).value, "Varmepumpe 1 DHW Priority");
    assert.deepEqual(warnings, []);
  });
});

describe("ATW hot water", () => {
  test("the tank thermostat has a 40-60 C range and heats only", () => {
    const { hotWater, C, warnings } = setup();
    const service = required(hotWater);
    const target = service.getCharacteristic(C.TargetTemperature);
    const targetState = service.getCharacteristic(C.TargetHeatingCoolingState);

    assert.deepEqual([target.props.minValue, target.props.maxValue, target.props.minStep], [40, 60, 0.5]);
    assert.equal(target.value, 50);
    assert.deepEqual(targetState.props.validValues, [C.TargetHeatingCoolingState.HEAT]);
    assert.equal(targetState.value, C.TargetHeatingCoolingState.HEAT);
    assert.deepEqual(warnings, []);
  });

  test("whole-degree units get a 1 C step", () => {
    const { hotWater, C } = setup(atwUnit({ capabilities: atwCapabilities({ hasHalfDegrees: false }) }));

    assert.equal(required(hotWater).getCharacteristic(C.TargetTemperature).props.minStep, 1);
  });

  test("tank setpoints are rounded to the step and kept in range", async () => {
    const cases: Array<[halfDegrees: boolean, value: number, expected: number]> = [
      [true, 52.3, 52.5],
      [false, 52.4, 52],
      [true, 60, 60],
      [true, 40, 40],
    ];
    for (const [halfDegrees, value, expected] of cases) {
      const { hotWater, C, calls } = setup(atwUnit({ capabilities: atwCapabilities({ hasHalfDegrees: halfDegrees }) }));
      const target = required(hotWater).getCharacteristic(C.TargetTemperature);

      await writeCharacteristic(target, value);
      await settle();

      assert.deepEqual(calls(), [["setAtwTankTemperature", "atw-1", expected]], `${halfDegrees} ${value}`);
      assert.equal(target.value, expected);
    }
  });

  test("the tank shows HEAT only while the unit heats water", () => {
    const { hotWater, handler, C } = setup(atwUnit({ operationStatus: "HotWater" }));
    const current = required(hotWater).getCharacteristic(C.CurrentHeatingCoolingState);
    assert.equal(current.value, C.CurrentHeatingCoolingState.HEAT);

    for (const status of ["Heating", "Stop", "Cooling", "FreezeStat", null]) {
      handler.update(atwUnit({ operationStatus: status }), Date.now());
      assert.equal(current.value, C.CurrentHeatingCoolingState.OFF, String(status));
    }
  });

  test("a missing tank temperature keeps the last known value", async () => {
    const { hotWater, handler, C } = setup(atwUnit({ tankWaterTemperature: 47 }));

    handler.update(atwUnit({ tankWaterTemperature: null, roomTemperatureZone1: null }), Date.now());

    const current = required(hotWater).getCharacteristic(C.CurrentTemperature);
    assert.equal(await readCharacteristic(current), 47);
  });

  test("the priority switch forces hot water", async () => {
    const { priority, C, calls } = setup();

    await writeCharacteristic(required(priority).getCharacteristic(C.On), true);

    assert.deepEqual(calls(), [["setAtwForcedHotWater", "atw-1", true]]);
  });
});

describe("ATW zone", () => {
  test("thresholds have a 10-30 C range; heating step by capability, cooling step 1", () => {
    const { heaterCooler, C, warnings } = setup();
    const heating = heaterCooler.getCharacteristic(C.HeatingThresholdTemperature).props;
    const cooling = heaterCooler.getCharacteristic(C.CoolingThresholdTemperature).props;

    assert.deepEqual([heating.minValue, heating.maxValue, heating.minStep], [10, 30, 0.5]);
    assert.deepEqual([cooling.minValue, cooling.maxValue, cooling.minStep], [10, 30, 1]);
    assert.deepEqual(warnings, []);
  });

  test("COOL is offered only to units with a cooling mode", () => {
    const { C } = setup();
    const cases: Array<[cooling: boolean, expected: number[]]> = [
      [false, [C.TargetHeaterCoolerState.HEAT]],
      [true, [C.TargetHeaterCoolerState.HEAT, C.TargetHeaterCoolerState.COOL]],
    ];
    for (const [cooling, expected] of cases) {
      const { heaterCooler } = setup(atwUnit({ capabilities: atwCapabilities({ hasCoolingMode: cooling }) }));
      assert.deepEqual(heaterCooler.getCharacteristic(C.TargetHeaterCoolerState).props.validValues, expected);
    }
  });

  test("HEAT and COOL keep the heat strategy and skip a write within the family", async () => {
    const cases: Array<[current: AtwZoneMode | null, target: "heat" | "cool", expected: AtwZoneMode | null]> = [
      ["HeatCurve", "heat", null],
      ["HeatFlowTemperature", "heat", null],
      ["CoolFlowTemperature", "heat", "HeatFlowTemperature"],
      ["CoolRoomTemperature", "heat", "HeatRoomTemperature"],
      [null, "heat", "HeatRoomTemperature"],
      ["HeatFlowTemperature", "cool", "CoolFlowTemperature"],
      ["HeatCurve", "cool", "CoolRoomTemperature"],
      ["CoolRoomTemperature", "cool", null],
    ];
    for (const [current, target, expected] of cases) {
      const { heaterCooler, C, calls } = setup(atwUnit({ operationModeZone1: current }));

      await writeCharacteristic(
        heaterCooler.getCharacteristic(C.TargetHeaterCoolerState),
        target === "heat" ? C.TargetHeaterCoolerState.HEAT : C.TargetHeaterCoolerState.COOL,
      );

      assert.deepEqual(calls(), expected ? [["setAtwMode", "atw-1", expected]] : [], `${current} -> ${target}`);
    }
  });

  test("the current state follows power and the operation status", () => {
    const { C } = setup();
    const cases: Array<[power: boolean, status: string | null, expected: number]> = [
      [false, "Heating", C.CurrentHeaterCoolerState.INACTIVE],
      [true, "Heating", C.CurrentHeaterCoolerState.HEATING],
      [true, "Cooling", C.CurrentHeaterCoolerState.COOLING],
      [true, "HotWater", C.CurrentHeaterCoolerState.IDLE],
      [true, "Stop", C.CurrentHeaterCoolerState.IDLE],
      [true, "FreezeStat", C.CurrentHeaterCoolerState.IDLE],
    ];
    for (const [power, status, expected] of cases) {
      const { heaterCooler } = setup(atwUnit({ power, operationStatus: status }));
      assert.equal(heaterCooler.getCharacteristic(C.CurrentHeaterCoolerState).value, expected, `${power} ${status}`);
    }
  });

  test("zone setpoints use the step of the zone's family and are clamped", async () => {
    const cases: Array<[mode: AtwZoneMode, threshold: "heating" | "cooling", value: number, expected: number | null]> = [
      ["HeatRoomTemperature", "heating", 21.3, 21.5],
      ["HeatRoomTemperature", "heating", 30.2, 30],
      ["CoolRoomTemperature", "cooling", 22.5, 23],
      ["HeatRoomTemperature", "cooling", 24, null],
      ["CoolRoomTemperature", "heating", 21, null],
    ];
    for (const [mode, threshold, value, expected] of cases) {
      const { heaterCooler, C, calls } = setup(atwUnit({ operationModeZone1: mode }));
      const characteristic = heaterCooler.getCharacteristic(
        threshold === "heating" ? C.HeatingThresholdTemperature : C.CoolingThresholdTemperature,
      );

      await writeCharacteristic(characteristic, value);

      assert.deepEqual(
        calls(),
        expected === null ? [] : [["setAtwZoneTemperature", "atw-1", expected]],
        `${mode} ${threshold} ${value}`,
      );
    }
  });

  test("'cool to 23' switches the mode and sends the setpoint in one request", async () => {
    const { heaterCooler, C, calls, bursts } = setup(atwUnit({ operationModeZone1: "HeatFlowTemperature" }));

    await Promise.all([
      writeCharacteristic(heaterCooler.getCharacteristic(C.TargetHeaterCoolerState), C.TargetHeaterCoolerState.COOL),
      writeCharacteristic(heaterCooler.getCharacteristic(C.CoolingThresholdTemperature), 23),
    ]);

    assert.deepEqual(calls(), [
      ["setAtwMode", "atw-1", "CoolFlowTemperature"],
      ["setAtwZoneTemperature", "atw-1", 23],
    ]);
    assert.equal(bursts(), 1);
  });
});

describe("ATW write results and reachability", () => {
  test("a successful write updates state at once; older polls are ignored", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 50_000 });
    const { heaterCooler, handler, C, refresh } = setup(atwUnit({ operationModeZone1: "HeatRoomTemperature" }));
    const target = heaterCooler.getCharacteristic(C.TargetHeaterCoolerState);

    await writeCharacteristic(target, C.TargetHeaterCoolerState.COOL);
    assert.equal(target.value, C.TargetHeaterCoolerState.COOL);
    assert.equal(refresh.requests, 1);

    handler.update(atwUnit({ operationModeZone1: "HeatRoomTemperature" }), 49_999);
    assert.equal(target.value, C.TargetHeaterCoolerState.COOL);

    handler.update(atwUnit({ operationModeZone1: "HeatRoomTemperature" }), 50_001);
    assert.equal(target.value, C.TargetHeaterCoolerState.HEAT);
  });

  test("a failed write reports No Response and changes nothing", async () => {
    const { hotWater, C, api, client, refresh } = setup();
    const target = required(hotWater).getCharacteristic(C.TargetTemperature);
    client.failure = new Error("timeout");

    const status = await hapStatusOf(writeCharacteristic(target, 55));
    await settle();

    assert.equal(status, api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.equal(target.value, 50);
    assert.equal(refresh.requests, 0);
  });

  test("an unreachable unit answers No Response on every service", async () => {
    const { handler, heaterCooler, hotWater, priority, standby, C, api, calls } = setup();
    const failure = api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;

    handler.setReachable(false);
    for (const characteristic of [
      heaterCooler.getCharacteristic(C.CurrentTemperature),
      required(hotWater).getCharacteristic(C.CurrentTemperature),
      required(priority).getCharacteristic(C.On),
      required(standby).getCharacteristic(C.On),
    ]) {
      assert.equal(await hapStatusOf(readCharacteristic(characteristic)), failure);
    }
    assert.equal(await hapStatusOf(writeCharacteristic(required(hotWater).getCharacteristic(C.TargetTemperature), 55)), failure);
    assert.deepEqual(calls(), []);

    handler.setReachable(true);
    assert.equal(await readCharacteristic(required(hotWater).getCharacteristic(C.CurrentTemperature)), 45);
  });
});

describe("ATW services that config or capabilities disable", () => {
  test("hot water and standby services are removed from a cached accessory", () => {
    const cases: Array<[config: Partial<MelCloudHomeConfig>, unit: AtwUnit, hotWater: boolean, standby: boolean]> = [
      [{ enableDhw: false }, atwUnit(), false, true],
      [{}, atwUnit({ capabilities: atwCapabilities({ hasHotWater: false }) }), false, true],
      [{ enableStandby: false }, atwUnit(), true, false],
      [{}, atwUnit({ capabilities: atwCapabilities({ hasStandby: false }) }), true, false],
      [{}, atwUnit(), true, true],
    ];
    for (const [config, unit, hotWater, standby] of cases) {
      const cached = setup();
      const again = setup(unit, testConfig(config), cached);
      const label = JSON.stringify(config);

      assert.equal(again.hotWater !== undefined, hotWater, label);
      assert.equal(again.priority !== undefined, hotWater, label);
      assert.equal(again.standby !== undefined, standby, label);
      assert.equal(again.accessory.services.length, 2 + (hotWater ? 2 : 0) + (standby ? 1 : 0), label);
    }
  });
});
