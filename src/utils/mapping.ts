import { ATW_COOL_MODES, type AtaCapabilities, type AtaOperationMode, type AtwCoolMode } from "../types";

export const getAtaTemperatureRange = (
  mode: AtaOperationMode | null,
  capabilities: AtaCapabilities,
): { min: number; max: number } => {
  switch (mode) {
    case "Heat":
      return { min: capabilities.minTempHeat, max: capabilities.maxTempHeat };
    case "Cool":
    case "Dry":
      return {
        min: capabilities.minTempCoolDry,
        max: capabilities.maxTempCoolDry,
      };
    default:
      return {
        min: capabilities.minTempAutomatic,
        max: capabilities.maxTempAutomatic,
      };
  }
};

export const isAtwCoolMode = (mode: string | null): mode is AtwCoolMode =>
  mode !== null && (ATW_COOL_MODES as readonly string[]).includes(mode);
