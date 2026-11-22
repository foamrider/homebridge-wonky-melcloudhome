import type {
  AtaFanSpeed,
  AtaOperationMode,
  AtaVaneVertical,
  AtwZoneMode,
  RefreshRequester,
  UnitControl,
} from "../types";

export type ControlCall = {
  method: keyof UnitControl;
  args: unknown[];
  /** Calls with the same burst started in the same synchronous run, so the client merges them. */
  burst: number;
};

/** A UnitControl that records every call and succeeds, or fails while `failure` is set. */
export class FakeControl implements UnitControl {
  readonly calls: ControlCall[] = [];
  failure: Error | undefined;
  private burst = 0;
  private burstOpen = false;
  private gate: Promise<void> | undefined;

  /** Holds every call until the returned function runs, like a slow request. */
  hold(): () => void {
    let release = (): void => undefined;
    this.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      this.gate = undefined;
      release();
    };
  }

  setAtaPower(unitId: string, power: boolean, operationMode?: AtaOperationMode): Promise<void> {
    return this.record("setAtaPower", [unitId, power, operationMode]);
  }

  setAtaMode(unitId: string, mode: AtaOperationMode): Promise<void> {
    return this.record("setAtaMode", [unitId, mode]);
  }

  setAtaTemperature(unitId: string, temperature: number): Promise<void> {
    return this.record("setAtaTemperature", [unitId, temperature]);
  }

  setAtaFanSpeed(unitId: string, fanSpeed: AtaFanSpeed): Promise<void> {
    return this.record("setAtaFanSpeed", [unitId, fanSpeed]);
  }

  setAtaVaneVertical(unitId: string, direction: AtaVaneVertical): Promise<void> {
    return this.record("setAtaVaneVertical", [unitId, direction]);
  }

  setAtaStandby(unitId: string, standby: boolean): Promise<void> {
    return this.record("setAtaStandby", [unitId, standby]);
  }

  setAtwPower(unitId: string, power: boolean): Promise<void> {
    return this.record("setAtwPower", [unitId, power]);
  }

  setAtwMode(unitId: string, mode: AtwZoneMode): Promise<void> {
    return this.record("setAtwMode", [unitId, mode]);
  }

  setAtwZoneTemperature(unitId: string, temperature: number): Promise<void> {
    return this.record("setAtwZoneTemperature", [unitId, temperature]);
  }

  setAtwTankTemperature(unitId: string, temperature: number): Promise<void> {
    return this.record("setAtwTankTemperature", [unitId, temperature]);
  }

  setAtwForcedHotWater(unitId: string, enabled: boolean): Promise<void> {
    return this.record("setAtwForcedHotWater", [unitId, enabled]);
  }

  setAtwStandby(unitId: string, standby: boolean): Promise<void> {
    return this.record("setAtwStandby", [unitId, standby]);
  }

  private record(method: keyof UnitControl, args: unknown[]): Promise<void> {
    if (!this.burstOpen) {
      this.burst += 1;
      this.burstOpen = true;
      queueMicrotask(() => {
        this.burstOpen = false;
      });
    }
    this.calls.push({ method, args, burst: this.burst });
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    return this.gate ?? Promise.resolve();
  }
}

/** A RefreshRequester that counts refresh requests. */
export class FakeRefresh implements RefreshRequester {
  requests = 0;

  requestRefresh(): void {
    this.requests += 1;
  }
}
