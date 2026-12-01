import { MelCloudApiError } from "./errors";
import {
  ATA_FAN_SPEEDS,
  ATA_OPERATION_MODES,
  ATA_VANE_VERTICAL_DIRECTIONS,
  ATW_COOL_MODES,
  ATW_HEAT_MODES,
  type AtaCapabilities,
  type AtaFanSpeed,
  type AtaOperationMode,
  type AtaVaneVertical,
  type AtwCapabilities,
  type AtaUnit,
  type AtwUnit,
  type AtwZoneMode,
  type MelCloudUnit,
} from "../types";

export const ATA_DEFAULT_CAPABILITIES: AtaCapabilities = {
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
};

export const ATW_DEFAULT_CAPABILITIES: AtwCapabilities = {
  hasHotWater: true,
  hasCoolingMode: false,
  hasHalfDegrees: false,
  hasZone2: false,
  hasStandby: false,
};

const FAN_SPEED_NUMERIC_TO_WORD: Readonly<Record<string, AtaFanSpeed>> = {
  "0": "Auto",
  "1": "One",
  "2": "Two",
  "3": "Three",
  "4": "Four",
  "5": "Five",
};

const VANE_NUMERIC_TO_WORD: Readonly<Record<string, AtaVaneVertical>> = {
  "0": "Auto",
  "1": "One",
  "2": "Two",
  "3": "Three",
  "4": "Four",
  "5": "Five",
  "7": "Swing",
};

const ATW_ZONE_MODES: readonly AtwZoneMode[] = [...ATW_HEAT_MODES, ...ATW_COOL_MODES];


export type ParsedUnits = {
  units: MelCloudUnit[];
  /** Problems with individual entries that were skipped; safe to log. */
  warnings: string[];
};

type UnitKind = {
  type: MelCloudUnit["type"];
  listKey: "airToAirUnits" | "airToWaterUnits";
  label: string;
};

const UNIT_KINDS: readonly UnitKind[] = [
  { type: "ata", listKey: "airToAirUnits", label: "Air-to-Air" },
  { type: "atw", listKey: "airToWaterUnits", label: "Air-to-Water" },
];

const CONTROL_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const findValue = <T extends string>(values: readonly T[], value: string): T | undefined =>
  values.find((candidate) => candidate === value);

export const parseBool = (value: unknown): boolean => parseBoolOr(value, false);

export const parseBoolOr = (value: unknown, fallback: boolean): boolean => {
  if (typeof value === "boolean") {
    return value;
  }

  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (text === "true") {
    return true;
  }

  return text === "false" ? false : fallback;
};

export const parseFloatValue = (value: unknown): number | null => {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

// Normalize the MELCloud Home settings array into a simple name/value lookup.
export const parseSettings = (settings: unknown): Record<string, string> => {
  const parsed: Record<string, string> = {};
  if (!Array.isArray(settings)) {
    return parsed;
  }

  const entries: readonly unknown[] = settings;
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      continue;
    }

    const { value } = entry;
    parsed[entry.name] =
      typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : "";
  }

  return parsed;
};

export const normalizeAtaOperationMode = (value: string | undefined): AtaOperationMode | null =>
  value ? (findValue(ATA_OPERATION_MODES, value) ?? null) : null;

export const normalizeAtaFanSpeed = (value: string | undefined): AtaFanSpeed | null =>
  value ? (findValue(ATA_FAN_SPEEDS, value) ?? FAN_SPEED_NUMERIC_TO_WORD[value] ?? null) : null;

export const normalizeAtaVaneVertical = (value: string | undefined): AtaVaneVertical | null =>
  value
    ? (findValue(ATA_VANE_VERTICAL_DIRECTIONS, value) ?? VANE_NUMERIC_TO_WORD[value] ?? null)
    : null;

export const normalizeAtwZoneMode = (value: string | undefined): AtwZoneMode | null =>
  value ? (findValue(ATW_ZONE_MODES, value) ?? null) : null;

/** Makes a display name safe for HomeKit: no control characters or line breaks, single spaces. */
export const sanitizeUnitName = (value: unknown, fallback: string): string => {
  if (typeof value !== "string") {
    return fallback;
  }

  const name = value.replace(CONTROL_CHARACTERS, " ").replace(/\s+/g, " ").trim();
  return name === "" ? fallback : name;
};

const numberOr = (value: unknown, fallback: number): number => parseFloatValue(value) ?? fallback;

const parseFanSpeedCount = (value: unknown): number => {
  const count = parseFloatValue(value);
  return count !== null && Number.isInteger(count) && count >= 0 && count <= 5
    ? count
    : ATA_DEFAULT_CAPABILITIES.numberOfFanSpeeds;
};

export const parseAtaCapabilities = (value: unknown): AtaCapabilities => {
  const raw = isRecord(value) ? value : {};
  const defaults = ATA_DEFAULT_CAPABILITIES;

  return {
    minTempHeat: numberOr(raw.minTempHeat, defaults.minTempHeat),
    maxTempHeat: numberOr(raw.maxTempHeat, defaults.maxTempHeat),
    minTempCoolDry: numberOr(raw.minTempCoolDry, defaults.minTempCoolDry),
    maxTempCoolDry: numberOr(raw.maxTempCoolDry, defaults.maxTempCoolDry),
    minTempAutomatic: numberOr(raw.minTempAutomatic, defaults.minTempAutomatic),
    maxTempAutomatic: numberOr(raw.maxTempAutomatic, defaults.maxTempAutomatic),
    hasHalfDegreeIncrements: parseBoolOr(raw.hasHalfDegreeIncrements, defaults.hasHalfDegreeIncrements),
    hasAutomaticFanSpeed: parseBoolOr(raw.hasAutomaticFanSpeed, defaults.hasAutomaticFanSpeed),
    numberOfFanSpeeds: parseFanSpeedCount(raw.numberOfFanSpeeds),
    hasSwing: parseBoolOr(raw.hasSwing, defaults.hasSwing),
    hasAirDirection: parseBoolOr(raw.hasAirDirection, defaults.hasAirDirection),
    hasStandby: parseBoolOr(raw.hasStandby, defaults.hasStandby),
    hasCoolOperationMode: parseBoolOr(raw.hasCoolOperationMode, defaults.hasCoolOperationMode),
    hasHeatOperationMode: parseBoolOr(raw.hasHeatOperationMode, defaults.hasHeatOperationMode),
    hasAutoOperationMode: parseBoolOr(raw.hasAutoOperationMode, defaults.hasAutoOperationMode),
    hasDryOperationMode: parseBoolOr(raw.hasDryOperationMode, defaults.hasDryOperationMode),
  };
};

export const parseAtwCapabilities = (
  value: unknown,
  settings: Readonly<Record<string, string>>,
): AtwCapabilities => {
  const raw = isRecord(value) ? value : {};
  const defaults = ATW_DEFAULT_CAPABILITIES;

  return {
    hasHotWater: parseBoolOr(raw.hasHotWater, defaults.hasHotWater),
    hasCoolingMode:
      parseBool(settings.HasCoolingMode) || parseBoolOr(raw.hasCoolingMode, defaults.hasCoolingMode),
    hasHalfDegrees: parseBoolOr(raw.hasHalfDegrees, defaults.hasHalfDegrees),
    hasZone2: parseBoolOr(raw.hasZone2, defaults.hasZone2),
    hasStandby: parseBoolOr(raw.hasStandby, defaults.hasStandby),
  };
};

export const parseAtaUnit = (id: string, raw: Record<string, unknown>): AtaUnit => {
  const settings = parseSettings(raw.settings);
  const capabilities = isRecord(raw.capabilities) ? raw.capabilities : {};
  const unreportedFanCapabilities: Array<"hasAutomaticFanSpeed" | "numberOfFanSpeeds" | "hasSwing" | "hasAirDirection"> = [];
  for (const field of ["hasAutomaticFanSpeed", "hasSwing", "hasAirDirection"] as const) {
    if (parseBoolOr(capabilities[field], true) !== parseBoolOr(capabilities[field], false)) {
      unreportedFanCapabilities.push(field);
    }
  }
  const count = parseFloatValue(capabilities.numberOfFanSpeeds);
  if (count === null || !Number.isInteger(count) || count < 0 || count > 5) {
    unreportedFanCapabilities.push("numberOfFanSpeeds");
  }

  return {
    unreportedFanCapabilities,
    id,
    name: sanitizeUnitName(raw.givenDisplayName, "Air-to-Air"),
    type: "ata",
    power: parseBool(settings.Power),
    operationMode: normalizeAtaOperationMode(settings.OperationMode),
    setTemperature: parseFloatValue(settings.SetTemperature),
    roomTemperature: parseFloatValue(settings.RoomTemperature),
    setFanSpeed: normalizeAtaFanSpeed(settings.SetFanSpeed),
    vaneVerticalDirection: normalizeAtaVaneVertical(settings.VaneVerticalDirection),
    inStandbyMode: parseBool(settings.InStandbyMode),
    capabilities: parseAtaCapabilities(raw.capabilities),
  };
};

export const parseAtwUnit = (id: string, raw: Record<string, unknown>): AtwUnit => {
  const settings = parseSettings(raw.settings);

  return {
    id,
    name: sanitizeUnitName(raw.givenDisplayName, "Air-to-Water"),
    type: "atw",
    power: parseBool(settings.Power),
    operationModeZone1: normalizeAtwZoneMode(settings.OperationModeZone1),
    operationStatus: settings.OperationMode || null,
    setTemperatureZone1: parseFloatValue(settings.SetTemperatureZone1),
    roomTemperatureZone1: parseFloatValue(settings.RoomTemperatureZone1),
    setTankWaterTemperature: parseFloatValue(settings.SetTankWaterTemperature),
    tankWaterTemperature: parseFloatValue(settings.TankWaterTemperature),
    forcedHotWaterMode: parseBool(settings.ForcedHotWaterMode),
    inStandbyMode: parseBool(settings.InStandbyMode),
    capabilities: parseAtwCapabilities(raw.capabilities, settings),
  };
};

const readBuildingList = (context: Record<string, unknown>, key: string): readonly unknown[] => {
  const value = context[key];
  if (value === undefined || value === null) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new MelCloudApiError(`MELCloud Home context field "${key}" is not an array.`);
  }

  const list: readonly unknown[] = value;
  return list;
};

/**
 * Validates a GET /context body and maps every owned and guest unit. Entries that cannot be used
 * are skipped with a warning; a body with the wrong overall shape throws MelCloudApiError.
 */
export const parseUserContext = (body: unknown): ParsedUnits => {
  if (!isRecord(body)) {
    throw new MelCloudApiError("MELCloud Home context is not a JSON object.");
  }

  const buildings = [
    ...readBuildingList(body, "buildings"),
    ...readBuildingList(body, "guestBuildings"),
  ];
  const units: MelCloudUnit[] = [];
  const warnings: string[] = [];
  const seenIds = new Set<string>();

  buildings.forEach((building, buildingIndex) => {
    if (!isRecord(building)) {
      warnings.push(`Skipped building ${buildingIndex}: not an object.`);
      return;
    }

    for (const kind of UNIT_KINDS) {
      const list = building[kind.listKey];
      if (list === undefined || list === null) {
        continue;
      }

      if (!Array.isArray(list)) {
        warnings.push(`Skipped ${kind.listKey} in building ${buildingIndex}: not an array.`);
        continue;
      }

      const rawUnits: readonly unknown[] = list;
      rawUnits.forEach((unit, unitIndex) => {
        const position = `${kind.label} unit ${unitIndex} in building ${buildingIndex}`;
        if (!isRecord(unit) || typeof unit.id !== "string" || unit.id.trim() === "") {
          warnings.push(`Skipped ${position}: missing a string id.`);
          return;
        }

        if (seenIds.has(unit.id)) {
          warnings.push(`Skipped ${position}: duplicate id ${unit.id}.`);
          return;
        }

        seenIds.add(unit.id);
        units.push(kind.type === "ata" ? parseAtaUnit(unit.id, unit) : parseAtwUnit(unit.id, unit));
      });
    }
  });

  return { units, warnings };
};
