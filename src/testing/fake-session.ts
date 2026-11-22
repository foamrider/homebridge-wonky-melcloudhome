import type { PushListenerOptions } from "../client/push";
import type { MelCloudUnit, RefreshRequester, UnitAccessoryHandler, UnitType } from "../types";
import type { HandlerFactories, MelCloudHomeClient, PushConnection } from "../platform";
import type { Deferred } from "./async";

/**
 * A MELCloud Home client whose login and fetch results the test sets. Each call takes the next
 * queued outcome; with an empty queue, login succeeds and fetch returns `units`.
 */
export class FakeSession implements MelCloudHomeClient {
  readonly logins: Array<{ email: string; password: string }> = [];
  fetchCount = 0;
  hashCount = 0;
  units: MelCloudUnit[] = [];
  readonly loginOutcomes: Array<Error | Deferred<void>> = [];
  readonly fetchOutcomes: Array<Error | MelCloudUnit[] | Deferred<MelCloudUnit[]>> = [];

  login(email: string, password: string): Promise<void> {
    this.logins.push({ email, password });
    const outcome = this.loginOutcomes.shift();
    if (outcome instanceof Error) {
      return Promise.reject(outcome);
    }

    return outcome ? outcome.promise : Promise.resolve();
  }

  fetchUnits(): Promise<MelCloudUnit[]> {
    this.fetchCount += 1;
    const outcome = this.fetchOutcomes.shift();
    if (outcome instanceof Error) {
      return Promise.reject(outcome);
    }

    if (Array.isArray(outcome)) {
      return Promise.resolve(outcome);
    }

    return outcome ? outcome.promise : Promise.resolve(this.units);
  }

  getWebSocketHash(): Promise<string> {
    this.hashCount += 1;
    return Promise.resolve("hash");
  }

  setAtaPower(): Promise<void> {
    return Promise.resolve();
  }

  setAtaMode(): Promise<void> {
    return Promise.resolve();
  }

  setAtaTemperature(): Promise<void> {
    return Promise.resolve();
  }

  setAtaFanSpeed(): Promise<void> {
    return Promise.resolve();
  }

  setAtaVaneVertical(): Promise<void> {
    return Promise.resolve();
  }

  setAtaStandby(): Promise<void> {
    return Promise.resolve();
  }

  setAtwPower(): Promise<void> {
    return Promise.resolve();
  }

  setAtwMode(): Promise<void> {
    return Promise.resolve();
  }

  setAtwZoneTemperature(): Promise<void> {
    return Promise.resolve();
  }

  setAtwTankTemperature(): Promise<void> {
    return Promise.resolve();
  }

  setAtwForcedHotWater(): Promise<void> {
    return Promise.resolve();
  }

  setAtwStandby(): Promise<void> {
    return Promise.resolve();
  }
}

/** Records what the platform tells one accessory handler. */
export class FakeHandler implements UnitAccessoryHandler {
  readonly updates: Array<{ unit: MelCloudUnit; fetchedAt: number }> = [];
  readonly reachable: boolean[] = [];

  constructor(
    readonly type: UnitType,
    readonly unitId: string,
    readonly accessoryUuid: string,
    readonly refresh: RefreshRequester,
  ) {}

  update(unit: MelCloudUnit, fetchedAt: number): void {
    this.updates.push({ unit, fetchedAt });
  }

  setReachable(reachable: boolean): void {
    this.reachable.push(reachable);
  }
}

/** Handler factories that create FakeHandlers and keep them in creation order. */
export const fakeHandlers = (): { factories: HandlerFactories; created: FakeHandler[] } => {
  const created: FakeHandler[] = [];
  const factories: HandlerFactories = {
    ata: ({ unit, accessory, refresh }) => {
      const handler = new FakeHandler("ata", unit.id, accessory.UUID, refresh);
      accessory.context.type = "ata";
      created.push(handler);
      return handler;
    },
    atw: ({ unit, accessory, refresh }) => {
      const handler = new FakeHandler("atw", unit.id, accessory.UUID, refresh);
      accessory.context.type = "atw";
      created.push(handler);
      return handler;
    },
  };
  return { factories, created };
};

/** A push listener that records its options and lifecycle calls. */
export class FakePushListener implements PushConnection {
  started = 0;
  stopped = 0;

  constructor(readonly options: PushListenerOptions) {}

  start(): void {
    this.started += 1;
  }

  stop(): void {
    this.stopped += 1;
  }
}
