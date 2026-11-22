import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
} from "homebridge";

import { PLATFORM_NAME, PLUGIN_NAME } from "./settings";
import { parseConfig } from "./config";
import type {
  AccessoryDeps,
  AtaUnit,
  AtwUnit,
  MelCloudHomeConfig,
  MelCloudSession,
  MelCloudUnit,
  UnitAccessoryHandler,
  UnitControl,
  UnitType,
} from "./types";
import { createMelCloudClient } from "./client/melcloud";
import { PushListener, type PushListenerOptions } from "./client/push";
import { AtaAccessory } from "./accessories/ata";
import { AtwAccessory } from "./accessories/atw";
import { Backoff, formatDuration } from "./backoff";
import { RefreshScheduler } from "./refresh";
import { toHapName } from "./utils/mapping";

const REFRESH_DEBOUNCE_MS = 2_000;
const UNREACHABLE_AFTER_FAILURES = 2;
const MISSING_UNIT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export type MelCloudHomeClient = MelCloudSession & UnitControl;

export type HandlerFactories = {
  ata: (deps: AccessoryDeps<AtaUnit>) => UnitAccessoryHandler<AtaUnit>;
  atw: (deps: AccessoryDeps<AtwUnit>) => UnitAccessoryHandler<AtwUnit>;
};

export type PushConnection = {
  start(): void;
  stop(): void;
};

/** Replacements for tests. Homebridge never passes these, so production uses the defaults. */
export type PlatformOptions = {
  createClient?: (log: Logging) => MelCloudHomeClient;
  handlers?: HandlerFactories;
  createPushListener?: (options: PushListenerOptions) => PushConnection;
  random?: () => number;
};

type UnitHandlerEntry =
  | { type: "ata"; handler: UnitAccessoryHandler<AtaUnit> }
  | { type: "atw"; handler: UnitAccessoryHandler<AtwUnit> };

type Runtime = {
  client: MelCloudHomeClient;
  config: MelCloudHomeConfig;
  scheduler: RefreshScheduler;
};

const DEFAULT_HANDLERS: HandlerFactories = {
  ata: (deps) => new AtaAccessory(deps),
  atw: (deps) => new AtwAccessory(deps),
};

const FALLBACK_NAMES: Record<UnitType, string> = { ata: "Air Conditioner", atw: "Heat Pump" };

const accessoryName = (unit: MelCloudUnit): string => toHapName(unit.name, FALLBACK_NAMES[unit.type]);

type RenamableAccessory = { updateDisplayName(name: string): void };

const canRename = (accessory: object): accessory is RenamableAccessory =>
  typeof Reflect.get(accessory, "updateDisplayName") === "function";

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const readMissingSince = (accessory: PlatformAccessory): number | undefined => {
  const value: unknown = accessory.context.missingSince;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

export class MelCloudHomePlatform implements DynamicPlatformPlugin {
  private readonly accessories = new Map<string, PlatformAccessory>();
  private readonly handlers = new Map<string, UnitHandlerEntry>();
  private readonly handlerFactories: HandlerFactories;
  private readonly createPushListener: (options: PushListenerOptions) => PushConnection;
  private readonly backoff: Backoff;
  private loggedIn = false;
  private reportedEmptyUnitList = false;
  private push?: PushConnection;

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
    options: PlatformOptions = {},
  ) {
    this.handlerFactories = options.handlers ?? DEFAULT_HANDLERS;
    this.createPushListener =
      options.createPushListener ?? ((pushOptions) => new PushListener(pushOptions));
    this.backoff = new Backoff(options.random);

    const settings = parseConfig(this.log, this.config);
    if (!settings) {
      return;
    }

    const runtime: Runtime = {
      client: (options.createClient ?? createMelCloudClient)(this.log),
      config: settings,
      scheduler: new RefreshScheduler({
        intervalMs: settings.polling.pollingIntervalSeconds * 1000,
        debounceMs: REFRESH_DEBOUNCE_MS,
        refresh: () => this.refresh(runtime),
        onSuccess: (previousFailures) => this.handleSuccess(previousFailures),
        onFailure: (error, failures) => this.handleFailure(error, failures),
      }),
    };

    this.log.info("%s (%s) platform initialized.", PLUGIN_NAME, PLATFORM_NAME);

    this.api.on("didFinishLaunching", () => {
      runtime.scheduler.start();
    });

    this.api.on("shutdown", () => {
      runtime.scheduler.stop();
      this.push?.stop();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
    this.answerNoResponse(accessory);
  }

  private async refresh(runtime: Runtime): Promise<void> {
    if (!this.loggedIn) {
      await runtime.client.login(runtime.config.email, runtime.config.password);
      if (runtime.scheduler.stopped) {
        return;
      }

      this.loggedIn = true;
      this.log.info("Logged in to MELCloud Home.");
      this.startPush(runtime);
    }

    const fetchedAt = Date.now();
    const units = await runtime.client.fetchUnits();
    if (runtime.scheduler.stopped) {
      return;
    }

    this.log.debug("Fetched %d MELCloud Home units.", units.length);
    this.applyUnits(runtime, units, fetchedAt);
  }

  private startPush(runtime: Runtime): void {
    try {
      this.push = this.createPushListener({
        log: this.log,
        getHash: () => runtime.client.getWebSocketHash(),
        onUnitChanged: () => runtime.scheduler.requestRefresh(),
      });
      this.push.start();
    } catch (error) {
      this.log.warn(
        "MELCloud Home push updates could not start (%s); polling continues.",
        describeError(error),
      );
    }
  }

  private handleSuccess(previousFailures: number): void {
    this.backoff.reset();
    if (previousFailures > 0) {
      this.log.info(
        "MELCloud Home connection restored after %d failed attempt(s).",
        previousFailures,
      );
    }
  }

  private handleFailure(error: unknown, failures: number): number {
    const step = this.backoff.next(error);
    const action = this.loggedIn ? "refresh" : "login";
    const wait = formatDuration(step.delayMs);

    if (step.attempt > 1) {
      this.log.debug(
        "MELCloud Home %s failed again (%d in a row): %s Retrying in %s.",
        action,
        failures,
        describeError(error),
        wait,
      );
    } else if (step.kind === "credentials") {
      this.log.error(
        "MELCloud Home rejected the login; check email and password in the plugin settings. " +
          "Retrying in %s.",
        wait,
      );
    } else {
      this.log.warn(
        "MELCloud Home %s failed: %s Retrying in %s.",
        action,
        describeError(error),
        wait,
      );
    }

    if (failures === UNREACHABLE_AFTER_FAILURES && this.handlers.size > 0) {
      this.log.warn(
        "MELCloud Home failed %d times in a row; accessories show No Response until it recovers.",
        failures,
      );
      for (const { handler } of this.handlers.values()) {
        handler.setReachable(false);
      }
    }

    return step.delayMs;
  }

  private applyUnits(runtime: Runtime, units: MelCloudUnit[], fetchedAt: number): void {
    if (units.length === 0) {
      if (this.accessories.size > 0) {
        const level = this.reportedEmptyUnitList ? "debug" : "warn";
        this.log[level](
          "MELCloud Home returned no units; keeping %d cached accessories.",
          this.accessories.size,
        );
      }
      this.reportedEmptyUnitList = true;
      return;
    }

    this.reportedEmptyUnitList = false;
    const present = new Set<string>();
    for (const unit of units) {
      const uuid = this.api.hap.uuid.generate(unit.id);
      if (present.has(uuid)) {
        this.log.debug("Ignoring duplicate MELCloud Home unit %s.", unit.id);
        continue;
      }

      present.add(uuid);
      this.applyUnit(runtime, uuid, unit, fetchedAt);
    }

    for (const [uuid, accessory] of this.accessories) {
      if (!present.has(uuid)) {
        this.handleMissingUnit(uuid, accessory, fetchedAt);
      }
    }
  }

  private applyUnit(runtime: Runtime, uuid: string, unit: MelCloudUnit, fetchedAt: number): void {
    let accessory = this.accessories.get(uuid);
    const knownType = accessory ? this.knownTypeOf(uuid, accessory) : undefined;
    if (accessory && knownType !== undefined && knownType !== unit.type) {
      this.log.info("%s changed type to %s; replacing its accessory.", unit.name, unit.type);
      this.removeAccessory(uuid, accessory);
      accessory = undefined;
    }

    if (!accessory) {
      this.log.info("Adding MELCloud Home unit %s.", unit.name);
      accessory = new this.api.platformAccessory(accessoryName(unit), uuid);
      this.createHandler(runtime, accessory, unit);
      this.accessories.set(uuid, accessory);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    } else if (!this.handlers.has(uuid)) {
      this.clearNoResponse(accessory);
      this.repairName(accessory, unit);
      this.createHandler(runtime, accessory, unit);
    }

    if (readMissingSince(accessory) !== undefined) {
      this.log.info("%s is back in MELCloud Home.", unit.name);
      delete accessory.context.missingSince;
      this.api.updatePlatformAccessories([accessory]);
    }

    const entry = this.handlers.get(uuid);
    if (entry?.type === "ata" && unit.type === "ata") {
      entry.handler.update(unit, fetchedAt);
      entry.handler.setReachable(true);
    } else if (entry?.type === "atw" && unit.type === "atw") {
      entry.handler.update(unit, fetchedAt);
      entry.handler.setReachable(true);
    }
  }

  // HAP checks the name of every accessory that Homebridge restores. A name it rejects is logged at
  // each start and can keep the Home app from adding the accessory, so it is replaced once.
  // Homebridge 1.8 has no rename API (updateDisplayName arrived in 1.9.0), so there the old name
  // stays. Drop this check when the peer range no longer includes Homebridge 1.8.
  private repairName(accessory: PlatformAccessory, unit: MelCloudUnit): void {
    const currentName = accessory.displayName;
    const safeName = toHapName(currentName, accessoryName(unit));
    if (safeName === currentName) {
      return;
    }

    if (!canRename(accessory)) {
      this.log.debug("This Homebridge version cannot rename %s; keeping its name.", currentName);
      return;
    }

    accessory.updateDisplayName(safeName);
    this.api.updatePlatformAccessories([accessory]);
  }

  /** The type of the handler, or for a cached accessory without one, the type it was created for. */
  private knownTypeOf(uuid: string, accessory: PlatformAccessory): UnitType | undefined {
    const entry = this.handlers.get(uuid);
    if (entry) {
      return entry.type;
    }

    const cachedType: unknown = accessory.context.type;
    return cachedType === "ata" || cachedType === "atw" ? cachedType : undefined;
  }

  private createHandler(runtime: Runtime, accessory: PlatformAccessory, unit: MelCloudUnit): void {
    const deps = {
      log: this.log,
      api: this.api,
      accessory,
      client: runtime.client,
      config: runtime.config,
      refresh: runtime.scheduler,
    };

    const entry: UnitHandlerEntry =
      unit.type === "ata"
        ? { type: "ata", handler: this.handlerFactories.ata({ ...deps, unit }) }
        : { type: "atw", handler: this.handlerFactories.atw({ ...deps, unit }) };
    this.handlers.set(accessory.UUID, entry);
  }

  private handleMissingUnit(uuid: string, accessory: PlatformAccessory, fetchedAt: number): void {
    const missingSince = readMissingSince(accessory);
    if (missingSince === undefined) {
      this.log.warn(
        "%s is missing from MELCloud Home; it is removed if it stays missing for 7 days.",
        accessory.displayName,
      );
      accessory.context.missingSince = fetchedAt;
      this.api.updatePlatformAccessories([accessory]);
    } else if (fetchedAt - missingSince >= MISSING_UNIT_GRACE_MS) {
      this.log.info(
        "Removing %s: missing from MELCloud Home for 7 days.",
        accessory.displayName,
      );
      this.removeAccessory(uuid, accessory);
      return;
    }

    this.handlers.get(uuid)?.handler.setReachable(false);
  }

  private removeAccessory(uuid: string, accessory: PlatformAccessory): void {
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.accessories.delete(uuid);
    this.handlers.delete(uuid);
  }

  /**
   * Cached accessories exist before any unit data. Without handlers HomeKit would read stale
   * values and see writes succeed, so they answer "No Response" until their real handler exists.
   */
  private answerNoResponse(accessory: PlatformAccessory): void {
    const { HAPStatus, HapStatusError } = this.api.hap;
    const noResponse = (): never => {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    };

    for (const characteristic of this.unitCharacteristics(accessory)) {
      characteristic.onGet(noResponse).onSet(noResponse);
    }
  }

  private clearNoResponse(accessory: PlatformAccessory): void {
    for (const characteristic of this.unitCharacteristics(accessory)) {
      characteristic.removeOnGet().removeOnSet();
      // A failed read stores its status on the characteristic, and one without a handler keeps
      // answering with that status. Setting the cached value again clears it and keeps the value,
      // such as a name the user gave the service.
      if (characteristic.value !== null) {
        characteristic.updateValue(characteristic.value);
      }
    }
  }

  private unitCharacteristics(accessory: PlatformAccessory): Characteristic[] {
    const informationUuid = this.api.hap.Service.AccessoryInformation.UUID;
    return accessory.services
      .filter((service) => service.UUID !== informationUuid)
      .flatMap((service) => service.characteristics);
  }
}
