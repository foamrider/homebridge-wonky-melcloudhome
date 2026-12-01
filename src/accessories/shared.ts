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

/** Where the fields of a pending batch came from (see currentWriteId). */
export type ChangeOrigin<TChange> = {
  /** The HomeKit write that the incoming change belongs to. */
  writeId: number;
  /** The HomeKit write that last set `field` in the pending batch. */
  writeIdOf(field: Extract<keyof TChange, string>): number | undefined;
};

type PendingWrite<TChange> = {
  change: TChange;
  /** For each field of `change`, the HomeKit write that last set it. */
  fieldWriteIds: Map<string, number>;
  done: Promise<void>;
  /** Holds the batch until no change has arrived for `quietMs`, at most MAX_QUIET_MS after the first. */
  extendQuiet(quietMs: number): void;
};

/** The longest that a quiet window holds a batch after its first change. */
const MAX_QUIET_MS = 1_000;

/** A batch not planned this long after its first change fails instead of being sent late. */
export const MAX_PLAN_DELAY_MS = 1_500;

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
  private writeId = 0;
  private writeIdOpen = false;
  /** Settles when the latest batch has been sent, or has failed. */
  private lastWrite: Promise<void> = Promise.resolve();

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

  /**
   * Merges a change into the pending batch. `origin` tells which HomeKit write (a scene, or Siri
   * setting several characteristics, is one write) each field came from, so a subclass can tell a
   * field of the same write from one of a later, separate action. By default a later value
   * replaces an earlier one field by field.
   */
  protected mergeChange(pending: TChange, incoming: TChange, origin: ChangeOrigin<TChange>): void {
    void origin;
    Object.assign(pending, incoming);
  }

  /** Turns one batch of HomeKit writes into client calls. An empty plan sends nothing. */
  protected abstract planWrite(change: TChange, fieldWriteIds: ReadonlyMap<string, number>): PlannedWrite<TUnit>;

  /**
   * Answers reads with the pushed value and, with `toChange`, queues writes as unit changes.
   * With `quietMs`, a write waits until the characteristic has been still for that long.
   */
  protected bind(
    characteristic: Characteristic,
    toChange?: (value: CharacteristicValue) => TChange,
    quietMs = 0,
  ): void {
    characteristic.onGet(() => {
      this.assertReachable();
      return characteristic.value;
    });

    if (toChange) {
      characteristic.onSet((value) => {
        this.assertReachable();
        return this.queueWrite(toChange(value), quietMs);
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
    const safeName = toHapName(name, fallbackName);
    const service =
      this.accessory.getServiceById(type, subtype) ??
      this.accessory.addService(type, safeName, subtype);
    return this.nameService(service, safeName);
  }

  /** Gives a secondary service a HomeKit-safe Name and, the first time, a ConfiguredName. */
  protected nameService(service: Service, safeName: string): Service {
    const { Characteristic } = this.api.hap;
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

  // HAP runs the handlers of every characteristic in one HomeKit write before the next macrotask,
  // so changes that share this number came from the same write.
  private currentWriteId(): number {
    if (!this.writeIdOpen) {
      this.writeId += 1;
      this.writeIdOpen = true;
      setImmediate(() => {
        this.writeIdOpen = false;
      });
    }
    return this.writeId;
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
  // A slider drag is a stream of separate writes instead; `quietMs` holds the batch until the
  // stream stops, because the unit can settle on an earlier value when they arrive in a row.
  //
  // Batches are planned one at a time, against the state the previous batch left, so an action
  // made during a slow request is not mistaken for "no change". While a batch waits, later changes
  // still join it. A batch still unplanned MAX_PLAN_DELAY_MS after its first change fails at that
  // moment and leaves the queue position to a new batch, so a later action gets its own budget.
  // With the client's 6.5 s queue deadline, nothing is sent after HAP's 9 s write timeout has
  // already reported the write to HomeKit as failed.
  private queueWrite(change: TChange, quietMs: number): Promise<void> {
    const pending = this.pendingWrite;
    if (pending) {
      const writeId = this.currentWriteId();
      this.mergeChange(pending.change, change, {
        writeId,
        writeIdOf: (field) => pending.fieldWriteIds.get(field),
      });
      for (const field of Object.keys(change)) {
        pending.fieldWriteIds.set(field, writeId);
      }
      if (quietMs > 0) {
        pending.extendQuiet(quietMs);
      }
      return pending.done;
    }

    const firstChangeAt = Date.now();
    const previous = this.lastWrite;
    let resolveDone = (): void => undefined;
    let rejectDone = (error: unknown): void => void error;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    let quietUntil = 0;
    let expired = false;

    const next: PendingWrite<TChange> = {
      change: { ...change },
      fieldWriteIds: new Map(Object.keys(change).map((field) => [field, this.currentWriteId()])),
      done,
      extendQuiet: (ms) => {
        quietUntil = Math.min(Date.now() + ms, firstChangeAt + MAX_QUIET_MS);
      },
    };
    if (quietMs > 0) {
      next.extendQuiet(quietMs);
    }

    // Re-reads the deadline after each wait, because a change that arrived meanwhile moves it.
    const waitForQuiet = async (): Promise<void> => {
      for (let wait = quietUntil - Date.now(); wait > 0 && !expired; wait = quietUntil - Date.now()) {
        await new Promise<void>((resolve) => setTimeout(resolve, wait));
      }
    };

    const expiry = setTimeout(() => {
      expired = true;
      if (this.pendingWrite === next) {
        this.pendingWrite = undefined;
      }
      this.log.warn("A HomeKit change to %s was not sent: an earlier change took too long.", this.unit.name);
      rejectDone(this.communicationFailure());
    }, MAX_PLAN_DELAY_MS);

    // Resolves when this batch no longer holds up the next one, and never rejects: an expired
    // batch sends nothing, so the next batch still waits for the one before it.
    this.lastWrite = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => previous)
      .then(waitForQuiet)
      .then(async () => {
        clearTimeout(expiry);
        if (this.pendingWrite === next) {
          this.pendingWrite = undefined;
        }
        if (expired) {
          return;
        }
        try {
          await this.sendWrite(next.change, next.fieldWriteIds);
          resolveDone();
        } catch (error) {
          rejectDone(error);
        }
      });

    this.pendingWrite = next;
    return done;
  }

  private async sendWrite(change: TChange, fieldWriteIds: ReadonlyMap<string, number>): Promise<void> {
    const plan = this.planWrite(change, fieldWriteIds);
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
