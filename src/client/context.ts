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
  type AtwZoneMode,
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const findValue = <T extends string>(values: readonly T[], value: string): T | undefined =>
  values.find((candidate) => candidate === value);

export const parseBool = (value: unknown): boolean => {
  if (typeof value === "boolean") {
    return value;
  }

  return typeof value === "string" && value.toLowerCase() === "true";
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
