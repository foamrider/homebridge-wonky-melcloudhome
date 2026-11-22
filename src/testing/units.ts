import type { Logging, PlatformAccessory } from "homebridge";

import type { AtaCapabilities, AtaUnit, AtwCapabilities, AtwUnit, MelCloudHomeConfig } from "../types";
import { FakeControl, FakeRefresh } from "./fake-control";
import { createTestHomebridge, type TestHomebridgeApi } from "./homebridge";
import { createTestLog, type LogEntry } from "./logging";

export const testConfig = (overrides: Partial<MelCloudHomeConfig> = {}): MelCloudHomeConfig => ({
  email: "user@example.com",
  password: "secret",
  polling: { pollingIntervalSeconds: 60 },
  enableFan: true,
  enableSwing: true,
  enableStandby: true,
  enableDhw: true,
  ...overrides,
});

export const ataCapabilities = (overrides: Partial<AtaCapabilities> = {}): AtaCapabilities => ({
  minTempHeat: 10,
  maxTempHeat: 31,
  minTempCoolDry: 16,
  maxTempCoolDry: 31,
  minTempAutomatic: 16,
  maxTempAutomatic: 31,
  hasHalfDegreeIncrements: true,
  hasAutomaticFanSpeed: true,
  numberOfFanSpeeds: 5,
  hasSwing: true,
  hasAirDirection: true,
  hasStandby: true,
  hasCoolOperationMode: true,
  hasHeatOperationMode: true,
  hasAutoOperationMode: true,
  hasDryOperationMode: true,
  ...overrides,
});

export const ataUnit = (overrides: Partial<AtaUnit> = {}): AtaUnit => ({
  id: "ata-1",
  name: "Living Room",
  type: "ata",
  power: true,
  inStandbyMode: false,
  operationMode: "Heat",
  setTemperature: 21,
  roomTemperature: 20,
  setFanSpeed: "Three",
  vaneVerticalDirection: "Auto",
  capabilities: ataCapabilities(),
  ...overrides,
});

export const atwCapabilities = (overrides: Partial<AtwCapabilities> = {}): AtwCapabilities => ({
  hasHotWater: true,
  hasCoolingMode: true,
  hasHalfDegrees: true,
  hasZone2: false,
  hasStandby: true,
  ...overrides,
});

export const atwUnit = (overrides: Partial<AtwUnit> = {}): AtwUnit => ({
  id: "atw-1",
  name: "Heat Pump",
  type: "atw",
  power: true,
  inStandbyMode: false,
  operationModeZone1: "HeatRoomTemperature",
  operationStatus: "Heating",
  setTemperatureZone1: 21,
  roomTemperatureZone1: 20,
  setTankWaterTemperature: 50,
  tankWaterTemperature: 45,
  forcedHotWaterMode: false,
  capabilities: atwCapabilities(),
  ...overrides,
});

export type AccessoryHarness = {
  api: TestHomebridgeApi;
  accessory: PlatformAccessory;
  client: FakeControl;
  refresh: FakeRefresh;
  log: Logging;
  logEntries: LogEntry[];
  /** HAP characteristic warnings for this accessory, without debug messages. */
  warnings: string[];
};

/** A real platform accessory with a recording client, ready for an accessory handler. */
export const createAccessoryHarness = (
  unitId: string,
  existing?: { api: TestHomebridgeApi; accessory: PlatformAccessory },
): AccessoryHarness => {
  const api = existing?.api ?? createTestHomebridge().api;
  const accessory =
    existing?.accessory ?? new api.platformAccessory("Unit", api.hap.uuid.generate(unitId));
  const warnings: string[] = [];
  accessory._associatedHAPAccessory.on(api.hap.AccessoryEventTypes.CHARACTERISTIC_WARNING, (warning) => {
    // homebridge does not re-export HAP's const enum of warning types, so compare the string value.
    const type: string = warning.type;
    if (type !== "debug-message") {
      warnings.push(`${warning.characteristic.displayName}: ${warning.message}`);
    }
  });
  const { log, entries } = createTestLog();
  return {
    api,
    accessory,
    client: new FakeControl(),
    refresh: new FakeRefresh(),
    log,
    logEntries: entries,
    warnings,
  };
};
