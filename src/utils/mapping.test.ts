import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { ataCapabilities, ataUnit, atwUnit } from "../testing/units";
import type { AtaOperationMode, AtwZoneMode } from "../types";
import {
  getAtaAllowedTargets,
  getAtaCoolingThresholdRange,
  getAtaHeatingThresholdRange,
  getAtaTarget,
  getAtaTemperatureRange,
  getAtwActivity,
  getAtwZoneModeForTarget,
  getAutoSetpoint,
  getFanSpeedForPercent,
  getFanSpeedPercent,
  getNumberedFanSpeeds,
  inferAtaActivity,
  normalizeSetpoint,
  toHapName,
} from "./mapping";

describe("ATA temperature ranges", () => {
  test("capability values inside the safe envelope are used per mode", () => {
    const capabilities = ataCapabilities({
      minTempHeat: 12,
      maxTempHeat: 28,
      minTempCoolDry: 18,
      maxTempCoolDry: 30,
      minTempAutomatic: 17,
      maxTempAutomatic: 29,
    });

    assert.deepEqual(getAtaTemperatureRange("Heat", capabilities), { min: 12, max: 28 });
    assert.deepEqual(getAtaTemperatureRange("Cool", capabilities), { min: 18, max: 30 });
    assert.deepEqual(getAtaTemperatureRange("Dry", capabilities), { min: 18, max: 30 });
    assert.deepEqual(getAtaTemperatureRange("Automatic", capabilities), { min: 17, max: 29 });
    assert.deepEqual(getAtaTemperatureRange("Fan", capabilities), { min: 17, max: 29 });
    assert.deepEqual(getAtaTemperatureRange(null, capabilities), { min: 17, max: 29 });
  });

  test("implausible capability values fall back to the safe envelope", () => {
    const capabilities = ataCapabilities({
      minTempHeat: Number.NaN,
      maxTempHeat: 40,
      minTempCoolDry: 8,
      maxTempCoolDry: 31,
      minTempAutomatic: 30,
      maxTempAutomatic: 20,
    });

    assert.deepEqual(getAtaTemperatureRange("Heat", capabilities), { min: 10, max: 31 });
    assert.deepEqual(getAtaTemperatureRange("Cool", capabilities), { min: 16, max: 31 });
    assert.deepEqual(getAtaTemperatureRange("Automatic", capabilities), { min: 16, max: 31 });
  });

  test("threshold ranges cover every mode that shows the threshold", () => {
    const capabilities = ataCapabilities({
      minTempHeat: 10,
      maxTempHeat: 28,
      minTempCoolDry: 19,
      maxTempCoolDry: 31,
      minTempAutomatic: 17,
      maxTempAutomatic: 29,
    });

    assert.deepEqual(getAtaHeatingThresholdRange(capabilities), { min: 10, max: 29 });
    assert.deepEqual(getAtaCoolingThresholdRange(capabilities), { min: 17, max: 31 });
  });
});

test("setpoints are rounded to the step and kept inside the range on a step", () => {
  const cases: Array<[value: number, min: number, max: number, step: number, expected: number]> = [
    [21.3, 10, 31, 0.5, 21.5],
    [21.2, 10, 31, 0.5, 21],
    [21.5, 10, 31, 1, 22],
    [5, 10, 31, 1, 10],
    [35, 10, 31, 1, 31],
    [16.2, 16.5, 31, 1, 17],
    [61, 40, 60, 0.5, 60],
  ];
  for (const [value, min, max, step, expected] of cases) {
    assert.equal(normalizeSetpoint(value, { min, max }, step), expected, `${value} in ${min}-${max}/${step}`);
  }
});

test("an Automatic setpoint is the midpoint of both thresholds, or the one sent", () => {
  assert.equal(getAutoSetpoint(20, 24), 22);
  assert.equal(getAutoSetpoint(20, undefined), 20);
  assert.equal(getAutoSetpoint(undefined, 24), 24);
  assert.equal(getAutoSetpoint(undefined, undefined), undefined);
});

test("ATA target states follow the mode capabilities", () => {
  const cases: Array<[heat: boolean, cool: boolean, auto: boolean, expected: string[]]> = [
    [true, true, true, ["heat", "cool", "auto"]],
    [false, true, false, ["cool"]],
    [true, false, true, ["heat", "auto"]],
    [false, false, false, ["heat", "cool", "auto"]],
  ];
  for (const [heat, cool, auto, expected] of cases) {
    const capabilities = ataCapabilities({
      hasHeatOperationMode: heat,
      hasCoolOperationMode: cool,
      hasAutoOperationMode: auto,
    });
    assert.deepEqual(getAtaAllowedTargets(capabilities), expected);
  }
});

test("ATA modes show as an allowed target state", () => {
  const cases: Array<[mode: AtaOperationMode | null, allowed: Array<"heat" | "cool" | "auto">, expected: string]> = [
    ["Heat", ["heat", "cool", "auto"], "heat"],
    ["Cool", ["heat", "cool", "auto"], "cool"],
    ["Dry", ["heat", "cool", "auto"], "cool"],
    ["Automatic", ["heat", "cool", "auto"], "auto"],
    ["Fan", ["heat", "cool", "auto"], "auto"],
    [null, ["heat", "cool", "auto"], "auto"],
    ["Fan", ["cool"], "cool"],
  ];
  for (const [mode, allowed, expected] of cases) {
    assert.equal(getAtaTarget(mode, allowed), expected, `${mode} with ${allowed.join(",")}`);
  }
});

test("ATA activity is inferred from mode, room and target temperature", () => {
  const cases: Array<[
    power: boolean,
    mode: AtaOperationMode | null,
    room: number | null,
    target: number | null,
    expected: string,
  ]> = [
    [false, "Heat", 18, 21, "inactive"],
    [true, "Heat", 18, 21, "heating"],
    [true, "Heat", 21, 21, "idle"],
    [true, "Cool", 25, 22, "cooling"],
    [true, "Cool", 22, 22, "idle"],
    [true, "Dry", 25, 22, "cooling"],
    [true, "Dry", 21, 22, "idle"],
    [true, "Automatic", 20.4, 21, "heating"],
    [true, "Automatic", 20.5, 21, "idle"],
    [true, "Automatic", 21.5, 21, "idle"],
    [true, "Automatic", 21.6, 21, "cooling"],
    [true, "Fan", 25, 21, "idle"],
    [true, null, 25, 21, "idle"],
    [true, "Heat", null, 21, "idle"],
    [true, "Heat", 18, null, "idle"],
  ];
  for (const [power, mode, room, target, expected] of cases) {
    const unit = ataUnit({ power, operationMode: mode, roomTemperature: room, setTemperature: target });
    assert.equal(inferAtaActivity(unit), expected, `${power} ${mode} ${room} ${target}`);
  }
});

test("ATW activity follows power and the operation status", () => {
  const cases: Array<[power: boolean, status: string | null, expected: string]> = [
    [false, "Heating", "inactive"],
    [true, "Heating", "heating"],
    [true, "Cooling", "cooling"],
    [true, "HotWater", "idle"],
    [true, "Stop", "idle"],
    [true, "FreezeStat", "idle"],
    [true, null, "idle"],
  ];
  for (const [power, status, expected] of cases) {
    assert.equal(getAtwActivity(atwUnit({ power, operationStatus: status })), expected, `${power} ${status}`);
  }
});

test("ATW HEAT and COOL keep the zone's control strategy", () => {
  const cases: Array<[target: "heat" | "cool", current: AtwZoneMode | null, expected: AtwZoneMode | null]> = [
    ["heat", "HeatRoomTemperature", null],
    ["heat", "HeatFlowTemperature", null],
    ["heat", "HeatCurve", null],
    ["heat", "CoolFlowTemperature", "HeatFlowTemperature"],
    ["heat", "CoolRoomTemperature", "HeatRoomTemperature"],
    ["heat", null, "HeatRoomTemperature"],
    ["cool", "CoolRoomTemperature", null],
    ["cool", "CoolFlowTemperature", null],
    ["cool", "HeatFlowTemperature", "CoolFlowTemperature"],
    ["cool", "HeatRoomTemperature", "CoolRoomTemperature"],
    ["cool", "HeatCurve", "CoolRoomTemperature"],
    ["cool", null, "CoolRoomTemperature"],
  ];
  for (const [target, current, expected] of cases) {
    assert.equal(getAtwZoneModeForTarget(target, current), expected, `${target} from ${current}`);
  }
});

describe("fan speeds", () => {
  test("a unit has the numbered speeds One up to its speed count", () => {
    assert.deepEqual(getNumberedFanSpeeds(3), ["One", "Two", "Three"]);
    assert.deepEqual(getNumberedFanSpeeds(5), ["One", "Two", "Three", "Four", "Five"]);
    assert.deepEqual(getNumberedFanSpeeds(0), []);
    assert.deepEqual(getNumberedFanSpeeds(9), ["One", "Two", "Three", "Four", "Five"]);
    assert.deepEqual(getNumberedFanSpeeds(Number.NaN), []);
  });

  test("numbered speeds map to evenly spaced percentages and back", () => {
    const three = getNumberedFanSpeeds(3);
    assert.equal(getFanSpeedPercent("One", three), 100 / 3);
    assert.equal(getFanSpeedPercent("Three", three), 100);
    assert.equal(getFanSpeedPercent("Auto", three), null);
    assert.equal(getFanSpeedPercent("Five", three), null);
    assert.equal(getFanSpeedPercent(null, three), null);

    assert.equal(getFanSpeedForPercent(100 / 3, three), "One");
    assert.equal(getFanSpeedForPercent(1, three), "One");
    assert.equal(getFanSpeedForPercent(66.6, three), "Two");
    assert.equal(getFanSpeedForPercent(100, three), "Three");
    assert.equal(getFanSpeedForPercent(60, getNumberedFanSpeeds(5)), "Three");
  });
});

test("names keep what HAP accepts and replace the rest", () => {
  const cases: Array<[text: string, expected: string]> = [
    ["Living Room Fan", "Living Room Fan"],
    ["Living Room A/C Fan", "Living Room A/C Fan"],
    ["Stue-Varmepumpe", "Stue-Varmepumpe"],
    ["Varmepumpe #1", "Varmepumpe 1"],
    ["(Kid's room) - Standby!", "Kid's room) - Standby"],
    ["Line\nbreak", "Line break"],
    ["Stue Varmepumpe", "Stue Varmepumpe"],
    ["Kjøkken 2", "Kjøkken 2"],
    ["'Office'", "Office"],
    ["!!!", "Fallback"],
  ];
  for (const [text, expected] of cases) {
    assert.equal(toHapName(text, "Fallback"), expected, text);
  }
});
