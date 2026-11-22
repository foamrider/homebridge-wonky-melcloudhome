import type { AtaUnit, AtwUnit } from "../types";

/** An air-to-air unit with typical capabilities. */
export const ataUnit = (id: string, overrides: Partial<AtaUnit> = {}): AtaUnit => ({
  id,
  name: `ATA ${id}`,
  type: "ata",
  power: true,
  inStandbyMode: false,
  operationMode: "Heat",
  setTemperature: 21,
  roomTemperature: 20,
  setFanSpeed: "Auto",
  vaneVerticalDirection: "Auto",
  capabilities: {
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
    hasStandby: false,
    hasCoolOperationMode: true,
    hasHeatOperationMode: true,
    hasAutoOperationMode: true,
    hasDryOperationMode: true,
  },
  ...overrides,
});

/** An air-to-water unit with a hot water tank and one zone. */
export const atwUnit = (id: string, overrides: Partial<AtwUnit> = {}): AtwUnit => ({
  id,
  name: `ATW ${id}`,
  type: "atw",
  power: true,
  inStandbyMode: false,
  operationModeZone1: "HeatRoomTemperature",
  operationStatus: "Heating",
  setTemperatureZone1: 21,
  roomTemperatureZone1: 20,
  setTankWaterTemperature: 50,
  tankWaterTemperature: 48,
  forcedHotWaterMode: false,
  capabilities: {
    hasHotWater: true,
    hasCoolingMode: false,
    hasHalfDegrees: false,
    hasZone2: false,
    hasStandby: false,
  },
  ...overrides,
});
