import type { API, Logging, PlatformAccessory } from "homebridge";

type PollingConfig = {
  pollingIntervalSeconds: number;
};

export type MelCloudHomeConfig = {
  email: string;
  password: string;
  polling: PollingConfig;
  enableFan: boolean;
  enableSwing: boolean;
  enableStandby: boolean;
  enableDhw: boolean;
};

export const ATA_OPERATION_MODES = ["Heat", "Cool", "Automatic", "Dry", "Fan"] as const;
export type AtaOperationMode = (typeof ATA_OPERATION_MODES)[number];

export const ATA_FAN_SPEEDS = ["Auto", "One", "Two", "Three", "Four", "Five"] as const;
export type AtaFanSpeed = (typeof ATA_FAN_SPEEDS)[number];

export const ATA_VANE_VERTICAL_DIRECTIONS = [
  "Auto",
  "Swing",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
] as const;
export type AtaVaneVertical = (typeof ATA_VANE_VERTICAL_DIRECTIONS)[number];

export const ATW_HEAT_MODES = ["HeatRoomTemperature", "HeatFlowTemperature", "HeatCurve"] as const;
export type AtwHeatMode = (typeof ATW_HEAT_MODES)[number];

export const ATW_COOL_MODES = ["CoolRoomTemperature", "CoolFlowTemperature"] as const;
export type AtwCoolMode = (typeof ATW_COOL_MODES)[number];

export type AtwZoneMode = AtwHeatMode | AtwCoolMode;

export type UnitType = "ata" | "atw";

export type AtaCapabilities = {
  minTempHeat: number;
  maxTempHeat: number;
  minTempCoolDry: number;
  maxTempCoolDry: number;
  minTempAutomatic: number;
  maxTempAutomatic: number;
  hasHalfDegreeIncrements: boolean;
  hasAutomaticFanSpeed: boolean;
  /** 0 to 5. */
  numberOfFanSpeeds: number;
  hasSwing: boolean;
  hasAirDirection: boolean;
  hasStandby: boolean;
  hasCoolOperationMode: boolean;
  hasHeatOperationMode: boolean;
  hasAutoOperationMode: boolean;
  hasDryOperationMode: boolean;
};

export type AtwCapabilities = {
  hasHotWater: boolean;
  hasCoolingMode: boolean;
  hasHalfDegrees: boolean;
  hasZone2: boolean;
  hasStandby: boolean;
};

type BaseUnit = {
  id: string;
  name: string;
  type: UnitType;
  power: boolean;
  inStandbyMode: boolean;
};

export type AtaUnit = BaseUnit & {
  /** Fan capabilities absent or invalid in this response; retain the last report. */
  unreportedFanCapabilities?: ReadonlyArray<"hasAutomaticFanSpeed" | "numberOfFanSpeeds" | "hasSwing" | "hasAirDirection">;
  type: "ata";
  operationMode: AtaOperationMode | null;
  setTemperature: number | null;
  roomTemperature: number | null;
  setFanSpeed: AtaFanSpeed | null;
  vaneVerticalDirection: AtaVaneVertical | null;
  capabilities: AtaCapabilities;
};

export type AtwUnit = BaseUnit & {
  type: "atw";
  operationModeZone1: AtwZoneMode | null;
  /** Read-only `OperationMode` setting: Stop, HotWater, Heating, Cooling, FreezeStat, or another value. */
  operationStatus: string | null;
  setTemperatureZone1: number | null;
  roomTemperatureZone1: number | null;
  setTankWaterTemperature: number | null;
  tankWaterTemperature: number | null;
  forcedHotWaterMode: boolean;
  capabilities: AtwCapabilities;
};

export type MelCloudUnit = AtaUnit | AtwUnit;

export interface AtaControl {
  /** Pass the current mode on power-on: a power-on without a mode can fault multi-split outdoor units. */
  setAtaPower(unitId: string, power: boolean, operationMode?: AtaOperationMode): Promise<void>;
  setAtaMode(unitId: string, mode: AtaOperationMode): Promise<void>;
  setAtaTemperature(unitId: string, temperature: number): Promise<void>;
  setAtaFanSpeed(unitId: string, fanSpeed: AtaFanSpeed): Promise<void>;
  setAtaVaneVertical(unitId: string, direction: AtaVaneVertical): Promise<void>;
  setAtaStandby(unitId: string, standby: boolean): Promise<void>;
}

export interface AtwControl {
  setAtwPower(unitId: string, power: boolean): Promise<void>;
  setAtwMode(unitId: string, mode: AtwZoneMode): Promise<void>;
  setAtwZoneTemperature(unitId: string, temperature: number): Promise<void>;
  setAtwTankTemperature(unitId: string, temperature: number): Promise<void>;
  setAtwForcedHotWater(unitId: string, enabled: boolean): Promise<void>;
  setAtwStandby(unitId: string, standby: boolean): Promise<void>;
}

/**
 * Control calls for one unit that start within a few milliseconds of each other are sent as
 * one request, and every merged call settles with that request's result.
 */
export type UnitControl = AtaControl & AtwControl;

export interface MelCloudSession {
  login(email: string, password: string): Promise<void>;
  fetchUnits(): Promise<MelCloudUnit[]>;
  /** Returns the credential for the push WebSocket. */
  getWebSocketHash(): Promise<string>;
}

export interface RefreshRequester {
  /** Asks for a state refresh soon; requests close together collapse into one refresh. */
  requestRefresh(): void;
}

export interface UnitAccessoryHandler<TUnit extends MelCloudUnit = MelCloudUnit> {
  /**
   * Applies state from a poll requested at `fetchedAt` (ms since epoch). State from a poll
   * requested before this accessory's last successful write is ignored.
   */
  update(unit: TUnit, fetchedAt: number): void;
  /** While false, the accessory answers HomeKit with "No Response". */
  setReachable(reachable: boolean): void;
}

export type AccessoryDeps<TUnit extends MelCloudUnit> = {
  log: Logging;
  api: API;
  accessory: PlatformAccessory;
  client: UnitControl;
  config: MelCloudHomeConfig;
  unit: TUnit;
  refresh: RefreshRequester;
};
