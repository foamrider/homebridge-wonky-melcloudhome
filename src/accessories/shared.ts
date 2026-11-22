import type {
  API,
  Characteristic,
  CharacteristicValue,
  Logging,
  PlatformAccessory,
  Service,
  WithUUID,
} from "homebridge";

import type {
  AccessoryDeps,
  MelCloudHomeConfig,
  MelCloudUnit,
  RefreshRequester,
  UnitAccessoryHandler,
  UnitControl,
} from "../types";
import { toHapName, type HeaterCoolerActivity, type HeaterCoolerTarget } from "../utils/mapping";

/** The client calls for one batch of HomeKit writes, and the unit state they produce on success. */
export type PlannedWrite<TUnit extends MelCloudUnit> = {
  calls: ReadonlyArray<() => Promise<void>>;
  patch: Partial<TUnit>;
};

type PendingWrite<TChange> = {
  change: TChange;
  done: Promise<void>;
};

/**
 * Owns the state, reachability, and write lifecycle that ATA and ATW accessories share.
 * Characteristic values are the single read model: `refreshCharacteristics` pushes the unit
 * state into them, and every onGet returns the pushed value.
 */
export abstract class UnitAccessory<TUnit extends MelCloudUnit, TChange extends object>
  implements UnitAccessoryHandler<TUnit>
{
  protected readonly log: Logging;
  protected readonly api: API;
  protected readonly accessory: PlatformAccessory;
  protected readonly client: UnitControl;
  protected readonly config: MelCloudHomeConfig;
  protected readonly informationService: Service;
  protected unit: TUnit;
  private readonly refresh: RefreshRequester;
  private reachable = true;
  private lastWriteCompletedAt = 0;
  private pendingWrite: PendingWrite<TChange> | undefined;

  protected constructor(deps: AccessoryDeps<TUnit>, model: string) {
    this.log = deps.log;
    this.api = deps.api;
    this.accessory = deps.accessory;
    this.client = deps.client;
    this.config = deps.config;
    this.unit = deps.unit;
    this.refresh = deps.refresh;

    this.accessory.context.unitId = deps.unit.id;
    this.accessory.context.type = deps.unit.type;

    const { Characteristic, Service } = this.api.hap;
    this.informationService = (
      this.accessory.getService(Service.AccessoryInformation) ??
      this.accessory.addService(Service.AccessoryInformation)
    )
      .setCharacteristic(Characteristic.Manufacturer, "Mitsubishi Electric")
      .setCharacteristic(Characteristic.Model, model)
      .setCharacteristic(Characteristic.SerialNumber, deps.unit.id);
  }

  update(unit: TUnit, fetchedAt: number): void {
    if (fetchedAt < this.lastWriteCompletedAt) {
      return;
    }

    this.unit = unit;
    this.refreshCharacteristics();
  }

  setReachable(reachable: boolean): void {
    this.reachable = reachable;
  }

  /** Pushes the current unit state into every characteristic. */
  protected abstract refreshCharacteristics(): void;

  /** Turns one batch of HomeKit writes into client calls. An empty plan sends nothing. */
  protected abstract planWrite(change: TChange): PlannedWrite<TUnit>;

  /** Answers reads with the pushed value and, with `toChange`, queues writes as unit changes. */
  protected bind(
    characteristic: Characteristic,
    toChange?: (value: CharacteristicValue) => TChange,
  ): void {
    characteristic.onGet(() => {
      this.assertReachable();
      return characteristic.value;
    });

    if (toChange) {
      characteristic.onSet((value) => {
        this.assertReachable();
        return this.queueWrite(toChange(value));
      });
    }
  }

  /** Removes every service of this accessory except AccessoryInformation and the given ones. */
  protected removeServicesExcept(keep: ReadonlyArray<Service | undefined>): void {
    const kept = new Set<Service>([this.informationService]);
    for (const service of keep) {
      if (service) {
        kept.add(service);
      }
    }
    for (const service of [...this.accessory.services]) {
      if (!kept.has(service)) {
        this.accessory.removeService(service);
      }
    }
  }

  /** Finds a secondary service by type and subtype, or adds it with a HomeKit-safe name. */
  protected secondaryService(
    type: WithUUID<typeof Service>,
    subtype: string,
    name: string,
    fallbackName: string,
  ): Service {
    const { Characteristic } = this.api.hap;
    const safeName = toHapName(name, fallbackName);
    const service =
      this.accessory.getServiceById(type, subtype) ??
      this.accessory.addService(type, safeName, subtype);

    service.setCharacteristic(Characteristic.Name, safeName);
    // iOS 16+ shows ConfiguredName for secondary services. It is set only once, so a name the
    // user gives the service in the Home app survives restarts.
    if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
      service.setCharacteristic(Characteristic.ConfiguredName, safeName);
    }
    return service;
  }

  /** Pushes a temperature kept inside the characteristic's range, or keeps the last value when unknown. */
  protected pushTemperature(characteristic: Characteristic, value: number | null): void {
    if (value === null) {
      return;
    }
    const { minValue, maxValue } = characteristic.props;
    characteristic.updateValue(
      Math.min(maxValue ?? value, Math.max(minValue ?? value, value)),
    );
  }

  protected toHapTarget(target: HeaterCoolerTarget): number {
    const { TargetHeaterCoolerState } = this.api.hap.Characteristic;
    switch (target) {
      case "heat":
        return TargetHeaterCoolerState.HEAT;
      case "cool":
        return TargetHeaterCoolerState.COOL;
      case "auto":
        return TargetHeaterCoolerState.AUTO;
    }
  }

  protected fromHapTarget(value: CharacteristicValue): HeaterCoolerTarget {
    const { TargetHeaterCoolerState } = this.api.hap.Characteristic;
    if (value === TargetHeaterCoolerState.HEAT) {
      return "heat";
    }
    return value === TargetHeaterCoolerState.COOL ? "cool" : "auto";
  }

  protected toHapActivity(activity: HeaterCoolerActivity): number {
    const { CurrentHeaterCoolerState } = this.api.hap.Characteristic;
    switch (activity) {
      case "inactive":
        return CurrentHeaterCoolerState.INACTIVE;
      case "idle":
        return CurrentHeaterCoolerState.IDLE;
      case "heating":
        return CurrentHeaterCoolerState.HEATING;
      case "cooling":
        return CurrentHeaterCoolerState.COOLING;
    }
  }

  private assertReachable(): void {
    if (!this.reachable) {
      throw this.communicationFailure();
    }
  }

  private communicationFailure(): Error {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  // HAP starts the handlers of every characteristic in one HomeKit write in the same tick, so
  // changes queued before the next macrotask belong to one user action and are planned together.
  private queueWrite(change: TChange): Promise<void> {
    if (this.pendingWrite) {
      Object.assign(this.pendingWrite.change, change);
      return this.pendingWrite.done;
    }

    const pending: PendingWrite<TChange> = {
      change: { ...change },
      done: new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
        this.pendingWrite = undefined;
        return this.sendWrite(pending.change);
      }),
    };
    this.pendingWrite = pending;
    return pending.done;
  }

  private async sendWrite(change: TChange): Promise<void> {
    const plan = this.planWrite(change);
    if (plan.calls.length > 0) {
      try {
        // Start every call in this tick so the client merges them into one request.
        await Promise.all(plan.calls.map((call) => call()));
      } catch (error) {
        this.log.error("Failed to update %s: %s", this.unit.name, error);
        throw this.communicationFailure();
      }

      this.unit = { ...this.unit, ...plan.patch };
      this.lastWriteCompletedAt = Date.now();
      this.refreshCharacteristics();
      this.refresh.requestRefresh();
    }

    // HAP stores the written value after the handler resolves, so push the unit state again
    // afterwards where it differs (a rounded or clamped setpoint, or an ignored write).
    setImmediate(() => this.refreshCharacteristics());
  }
}
