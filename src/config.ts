import type { Logging, PlatformConfig } from "homebridge";

import type { MelCloudHomeConfig } from "./types";

export const DEFAULT_POLLING_INTERVAL_SECONDS = 60;
export const MIN_POLLING_INTERVAL_SECONDS = 30;
export const MAX_POLLING_INTERVAL_SECONDS = 3600;

const BOOLEAN_DEFAULTS = {
  enableFan: true,
  enableSwing: true,
  enableStandby: false,
  enableDhw: true,
} as const;

type BooleanOption = keyof typeof BOOLEAN_DEFAULTS;

const parseBoolean = (log: Logging, config: PlatformConfig, name: BooleanOption): boolean => {
  const value: unknown = config[name];
  if (typeof value === "boolean") {
    return value;
  }

  const fallback = BOOLEAN_DEFAULTS[name];
  if (value !== undefined) {
    log.warn("Config %s must be true or false; using %s.", name, fallback);
  }

  return fallback;
};

const parsePollingInterval = (log: Logging, value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    if (value !== undefined) {
      log.warn(
        "Config pollingIntervalSeconds must be a number; using %d.",
        DEFAULT_POLLING_INTERVAL_SECONDS,
      );
    }

    return DEFAULT_POLLING_INTERVAL_SECONDS;
  }

  const seconds = Math.min(
    MAX_POLLING_INTERVAL_SECONDS,
    Math.max(MIN_POLLING_INTERVAL_SECONDS, Math.round(value)),
  );
  if (seconds !== value) {
    log.warn(
      "Config pollingIntervalSeconds %s must be a whole number from %d to %d; using %d.",
      value,
      MIN_POLLING_INTERVAL_SECONDS,
      MAX_POLLING_INTERVAL_SECONDS,
      seconds,
    );
  }

  return seconds;
};

/** Returns the validated config, or undefined after logging why the platform cannot start. */
export const parseConfig = (
  log: Logging,
  config: PlatformConfig,
): MelCloudHomeConfig | undefined => {
  const email = typeof config.email === "string" ? config.email.trim() : "";
  const password = typeof config.password === "string" ? config.password : "";

  if (!email || !password) {
    log.error(
      "MELCloud Home email and password are required; set them in the plugin settings. " +
        "The plugin stays inactive until then.",
    );
    return undefined;
  }

  const polling = {
    pollingIntervalSeconds: parsePollingInterval(log, config.pollingIntervalSeconds),
  };
  const enableFan = parseBoolean(log, config, "enableFan");
  const enableSwing = parseBoolean(log, config, "enableSwing");
  const enableStandby = parseBoolean(log, config, "enableStandby");
  const enableDhw = parseBoolean(log, config, "enableDhw");

  log.debug(
    "Config parsed: polling=%s, fan=%s, swing=%s, standby=%s, dhw=%s",
    JSON.stringify(polling),
    enableFan,
    enableSwing,
    enableStandby,
    enableDhw,
  );

  return {
    email,
    password,
    polling,
    enableFan,
    enableSwing,
    enableStandby,
    enableDhw,
  };
};
