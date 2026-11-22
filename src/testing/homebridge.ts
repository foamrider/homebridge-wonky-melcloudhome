import { createRequire } from "node:module";
import path from "node:path";

import type { API, PlatformAccessory } from "homebridge";

/** The API object a plugin receives, plus the lifecycle triggers that Homebridge itself calls. */
export type TestHomebridgeApi = API & {
  signalFinished(): void;
  signalShutdown(): void;
};

export type AccessoryCalls = {
  registered: PlatformAccessory[];
  unregistered: PlatformAccessory[];
  updated: PlatformAccessory[];
};

export type TestHomebridge = {
  api: TestHomebridgeApi;
  calls: AccessoryCalls;
};

type ApiModule = { HomebridgeAPI: new () => TestHomebridgeApi };

const isApiModule = (value: unknown): value is ApiModule =>
  typeof value === "object" &&
  value !== null &&
  "HomebridgeAPI" in value &&
  typeof value.HomebridgeAPI === "function";

// Homebridge does not export its API class, and 1.x and 2.x ship HAP under different package
// names. Loading api.js next to the installed Homebridge entry point gives tests the real HAP and
// PlatformAccessory of whichever major version is installed (lib/ in 1.x, dist/ in 2.x).
const loadHomebridgeApi = (): TestHomebridgeApi => {
  const localRequire = createRequire(__filename);
  const apiPath = path.join(path.dirname(localRequire.resolve("homebridge")), "api.js");
  const apiModule: unknown = localRequire(apiPath);
  if (!isApiModule(apiModule)) {
    throw new Error(`Unexpected Homebridge API module at ${apiPath}.`);
  }

  return new apiModule.HomebridgeAPI();
};

/** Creates a real Homebridge API that records accessory registry calls. */
export const createTestHomebridge = (): TestHomebridge => {
  const api = loadHomebridgeApi();
  const calls: AccessoryCalls = { registered: [], unregistered: [], updated: [] };

  const register = api.registerPlatformAccessories.bind(api);
  api.registerPlatformAccessories = (pluginIdentifier, platformName, accessories) => {
    calls.registered.push(...accessories);
    register(pluginIdentifier, platformName, accessories);
  };

  const unregister = api.unregisterPlatformAccessories.bind(api);
  api.unregisterPlatformAccessories = (pluginIdentifier, platformName, accessories) => {
    calls.unregistered.push(...accessories);
    unregister(pluginIdentifier, platformName, accessories);
  };

  const update = api.updatePlatformAccessories.bind(api);
  api.updatePlatformAccessories = (accessories) => {
    calls.updated.push(...accessories);
    update(accessories);
  };

  return { api, calls };
};
