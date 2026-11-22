import {
  ATA_FAN_SPEEDS,
  ATW_COOL_MODES,
  type AtaCapabilities,
  type AtaFanSpeed,
  type AtaOperationMode,
  type AtaUnit,
  type AtwCapabilities,
  type AtwCoolMode,
  type AtwUnit,
  type AtwZoneMode,
} from "../types";

export type TemperatureRange = { min: number; max: number };

/** The HomeKit HeaterCooler target states, without HAP's numeric constants. */
export type HeaterCoolerTarget = "heat" | "cool" | "auto";

/** The HomeKit HeaterCooler current states, without HAP's numeric constants. */
export type HeaterCoolerActivity = "inactive" | "idle" | "heating" | "cooling";

const ATA_HEAT_ENVELOPE: TemperatureRange = { min: 10, max: 31 };
const ATA_COOL_DRY_AUTO_ENVELOPE: TemperatureRange = { min: 16, max: 31 };

export const ATW_ZONE_RANGE: TemperatureRange = { min: 10, max: 30 };
export const ATW_TANK_RANGE: TemperatureRange = { min: 40, max: 60 };
export const ATW_COOLING_STEP = 1;

/** Room temperature distance from the setpoint at which Automatic mode counts as heating or cooling. */
const ATA_AUTO_DEADBAND = 0.5;

const isInside = (value: number, range: TemperatureRange): boolean =>
  Number.isFinite(value) && value >= range.min && value <= range.max;

// The cloud accepts and silently drops setpoints outside the unit's real range, so capability
// values are used only when they are plausible for that mode.
const rangeWithinEnvelope = (
  min: number,
  max: number,
  envelope: TemperatureRange,
): TemperatureRange => {
  const range = {
    min: isInside(min, envelope) ? min : envelope.min,
    max: isInside(max, envelope) ? max : envelope.max,
  };
  return range.min <= range.max ? range : envelope;
};

const spanOf = (first: TemperatureRange, second: TemperatureRange): TemperatureRange => ({
  min: Math.min(first.min, second.min),
  max: Math.max(first.max, second.max),
});

/** The setpoint range for an ATA mode. Fan mode and an unknown mode use the Automatic range. */
export const getAtaTemperatureRange = (
  mode: AtaOperationMode | null,
  capabilities: AtaCapabilities,
): TemperatureRange => {
  switch (mode) {
    case "Heat":
      return rangeWithinEnvelope(capabilities.minTempHeat, capabilities.maxTempHeat, ATA_HEAT_ENVELOPE);
    case "Cool":
    case "Dry":
      return rangeWithinEnvelope(
        capabilities.minTempCoolDry,
        capabilities.maxTempCoolDry,
        ATA_COOL_DRY_AUTO_ENVELOPE,
      );
    default:
      return rangeWithinEnvelope(
        capabilities.minTempAutomatic,
        capabilities.maxTempAutomatic,
        ATA_COOL_DRY_AUTO_ENVELOPE,
      );
  }
};

/** The HeatingThresholdTemperature range: every mode that shows it (Heat and Automatic). */
export const getAtaHeatingThresholdRange = (capabilities: AtaCapabilities): TemperatureRange =>
  spanOf(getAtaTemperatureRange("Heat", capabilities), getAtaTemperatureRange("Automatic", capabilities));

/** The CoolingThresholdTemperature range: every mode that shows it (Cool, Dry and Automatic). */
export const getAtaCoolingThresholdRange = (capabilities: AtaCapabilities): TemperatureRange =>
  spanOf(getAtaTemperatureRange("Cool", capabilities), getAtaTemperatureRange("Automatic", capabilities));

export const getAtaTemperatureStep = (capabilities: AtaCapabilities): number =>
  capabilities.hasHalfDegreeIncrements ? 0.5 : 1;

export const getAtwHeatingStep = (capabilities: AtwCapabilities): number =>
  capabilities.hasHalfDegrees ? 0.5 : 1;

/** Rounds a setpoint to the step and keeps it inside the range, on a step boundary. */
export const normalizeSetpoint = (value: number, range: TemperatureRange, step: number): number => {
  const min = Math.ceil(range.min / step) * step;
  const max = Math.floor(range.max / step) * step;
  return Math.min(max, Math.max(min, Math.round(value / step) * step));
};

/** One setpoint for an Automatic-mode write: the midpoint when HomeKit sent both thresholds. */
export const getAutoSetpoint = (heating?: number, cooling?: number): number | undefined => {
  if (heating !== undefined && cooling !== undefined) {
    return (heating + cooling) / 2;
  }
  return heating ?? cooling;
};

export const getAtaAllowedTargets = (capabilities: AtaCapabilities): HeaterCoolerTarget[] => {
  const targets: HeaterCoolerTarget[] = [];
  if (capabilities.hasHeatOperationMode) {
    targets.push("heat");
  }
  if (capabilities.hasCoolOperationMode) {
    targets.push("cool");
  }
  if (capabilities.hasAutoOperationMode) {
    targets.push("auto");
  }
  // HAP needs at least one valid value; a unit that reports no mode flags keeps all three.
  return targets.length > 0 ? targets : ["heat", "cool", "auto"];
};

/** Dry shows as COOL; Fan and an unknown mode show as AUTO, or the first allowed target without it. */
export const getAtaTarget = (
  mode: AtaOperationMode | null,
  allowed: readonly HeaterCoolerTarget[],
): HeaterCoolerTarget => {
  const preferred: HeaterCoolerTarget =
    mode === "Heat" ? "heat" : mode === "Cool" || mode === "Dry" ? "cool" : "auto";
  return allowed.includes(preferred) ? preferred : (allowed[0] ?? preferred);
};

export const getAtaModeForTarget = (target: HeaterCoolerTarget): AtaOperationMode => {
  switch (target) {
    case "heat":
      return "Heat";
    case "cool":
      return "Cool";
    case "auto":
      return "Automatic";
  }
};

/** MELCloud Home reports no ATA compressor state, so it is inferred from room and target temperature. */
export const inferAtaActivity = (unit: AtaUnit): HeaterCoolerActivity => {
  if (!unit.power) {
    return "inactive";
  }

  const room = unit.roomTemperature;
  const target = unit.setTemperature;
  if (room === null || target === null) {
    return "idle";
  }

  switch (unit.operationMode) {
    case "Heat":
      return room < target ? "heating" : "idle";
    case "Cool":
    case "Dry":
      return room > target ? "cooling" : "idle";
    case "Automatic":
      if (room < target - ATA_AUTO_DEADBAND) {
        return "heating";
      }
      return room > target + ATA_AUTO_DEADBAND ? "cooling" : "idle";
    default:
      return "idle";
  }
};

export const getAtwActivity = (unit: AtwUnit): HeaterCoolerActivity => {
  if (!unit.power) {
    return "inactive";
  }
  switch (unit.operationStatus) {
    case "Heating":
      return "heating";
    case "Cooling":
      return "cooling";
    default:
      return "idle";
  }
};

export const isAtwCoolMode = (mode: string | null): mode is AtwCoolMode =>
  ATW_COOL_MODES.some((coolMode) => coolMode === mode);

/**
 * The zone mode to write for a HEAT or COOL request, or null when the zone is already in that family.
 * Flow-temperature control is kept across the switch; the heat curve has no cooling counterpart.
 */
export const getAtwZoneModeForTarget = (
  target: "heat" | "cool",
  current: AtwZoneMode | null,
): AtwZoneMode | null => {
  if (target === "cool") {
    if (isAtwCoolMode(current)) {
      return null;
    }
    return current === "HeatFlowTemperature" ? "CoolFlowTemperature" : "CoolRoomTemperature";
  }

  if (current !== null && !isAtwCoolMode(current)) {
    return null;
  }
  return current === "CoolFlowTemperature" ? "HeatFlowTemperature" : "HeatRoomTemperature";
};

/** The numbered fan speeds a unit supports, One up to its speed count. */
export const getNumberedFanSpeeds = (numberOfFanSpeeds: number): AtaFanSpeed[] => {
  const count = Number.isFinite(numberOfFanSpeeds)
    ? Math.min(ATA_FAN_SPEEDS.length - 1, Math.max(0, Math.floor(numberOfFanSpeeds)))
    : 0;
  return ATA_FAN_SPEEDS.slice(1, count + 1);
};

/** The RotationSpeed percentage of a numbered speed, or null for Auto, unknown, or unsupported speeds. */
export const getFanSpeedPercent = (
  speed: AtaFanSpeed | null,
  speeds: readonly AtaFanSpeed[],
): number | null => {
  const index = speed === null ? -1 : speeds.indexOf(speed);
  return index < 0 ? null : ((index + 1) * 100) / speeds.length;
};

/** The numbered speed nearest to a non-zero RotationSpeed percentage. */
export const getFanSpeedForPercent = (
  percent: number,
  speeds: readonly AtaFanSpeed[],
): AtaFanSpeed | undefined => {
  const index = Math.min(speeds.length, Math.max(1, Math.round((percent * speeds.length) / 100)));
  return speeds[index - 1];
};

/**
 * A name that HAP accepts: letters, digits, spaces, and common punctuation (' ’ & ! . _ : ; ( ) / , -)
 * in the middle, and a letter or digit at both ends. HAP 2.x checks this; HAP 0.x checks nothing.
 */
export const toHapName = (text: string, fallback: string): string => {
  const name = text
    .replace(/[^\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]+/gu, " ")
    .replace(/\s+/g, " ")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  return name.length > 0 ? name : fallback;
};
