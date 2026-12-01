import type { Service } from "homebridge";

import type { AccessoryDeps, AtaFanSpeed, AtaOperationMode, AtaUnit } from "../types";
import {
  getAtaAllowedTargets,
  getAtaCoolingThresholdRange,
  getAtaHeatingThresholdRange,
  getAtaModeForTarget,
  getAtaTarget,
  getAtaTemperatureRange,
  getAtaTemperatureStep,
  getAutoSetpoint,
  getFanSpeedForPercent,
  getFanSpeedPercent,
  getNumberedFanSpeeds,
  inferAtaActivity,
  normalizeSetpoint,
  toHapName,
  type HeaterCoolerTarget,
} from "../utils/mapping";
import { UnitAccessory, type PlannedWrite } from "./shared";

/** How long the fan speed slider must be still before its speed is sent. */
export const FAN_SLIDER_QUIET_MS = 500;

/** The unit changes that one batch of HomeKit writes asks for. */
type AtaChange = {
  power?: boolean;
  /** Fan tile Active when the unit has automatic fan speed (Off = Auto, On = manual). */
  fanActive?: boolean;
  fanAuto?: boolean;
  target?: HeaterCoolerTarget;
  heatingThreshold?: number;
  coolingThreshold?: number;
  /** The last RotationSpeed position, in percent; a later position replaces an earlier one. */
  rotationSpeed?: number;
  /** Auto support when the slider action was accepted, before its quiet window. */
  rotationAuto?: boolean;
  fanMode?: "auto" | "manual";
  swing?: boolean;
  standby?: boolean;
};

export class AtaAccessory extends UnitAccessory<AtaUnit, AtaChange> {
  private readonly service: Service;
  private fanService?: Service;
  private swingEnabled = false;
  private readonly standbyService?: Service;
  private readonly allowedTargets: HeaterCoolerTarget[];
  private get fanSpeeds(): AtaFanSpeed[] {
    return getNumberedFanSpeeds(this.unit.capabilities.numberOfFanSpeeds);
  }
  private get hasAutoFan(): boolean {
    return this.unit.capabilities.hasAutomaticFanSpeed;
  }
  /** The last numbered speed, resumed when leaving Auto without picking a speed. */
  private lastManualSpeed: AtaFanSpeed | undefined;

  constructor(deps: AccessoryDeps<AtaUnit>) {
    super(deps, "Air-to-Air");
    const { Service } = this.api.hap;
    const { capabilities } = this.unit;

    this.allowedTargets = getAtaAllowedTargets(capabilities);

    this.service =
      this.accessory.getService(Service.HeaterCooler) ??
      this.accessory.addService(Service.HeaterCooler);
    this.service.setCharacteristic(
      this.api.hap.Characteristic.Name,
      toHapName(this.unit.name, "Air Conditioner"),
    );

    this.ensureFanService();
    if (this.config.enableStandby && capabilities.hasStandby) {
      this.standbyService = this.secondaryService(
        Service.Switch,
        "standby",
        `${this.unit.name} Standby`,
        "Standby",
      );
    }
    this.removeServicesExcept([this.service, this.fanService, this.standbyService]);

    this.configureHeaterCooler();
    this.configureStandby();
    this.refreshCharacteristics();
  }

  override update(unit: AtaUnit, fetchedAt: number): void {
    const capabilities = { ...unit.capabilities };
    for (const field of ["hasAutomaticFanSpeed", "hasSwing", "hasAirDirection"] as const) {
      if (unit.unreportedFanCapabilities?.includes(field)) {
        capabilities[field] = this.unit.capabilities[field];
      }
    }
    if (unit.unreportedFanCapabilities?.includes("numberOfFanSpeeds")) {
      capabilities.numberOfFanSpeeds = this.unit.capabilities.numberOfFanSpeeds;
    }
    super.update({ ...unit, capabilities }, fetchedAt);
  }

  protected refreshCharacteristics(): void {
    this.ensureFanService();
    const { Characteristic } = this.api.hap;
    this.rememberManualSpeed();
    const active = this.unit.power ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE;

    this.service.updateCharacteristic(Characteristic.Active, active);
    this.service.updateCharacteristic(
      Characteristic.TargetHeaterCoolerState,
      this.toHapTarget(getAtaTarget(this.unit.operationMode, this.allowedTargets)),
    );
    this.service.updateCharacteristic(
      Characteristic.CurrentHeaterCoolerState,
      this.toHapActivity(inferAtaActivity(this.unit)),
    );
    this.pushTemperature(
      this.service.getCharacteristic(Characteristic.CurrentTemperature),
      this.unit.roomTemperature,
    );
    this.pushTemperature(
      this.service.getCharacteristic(Characteristic.HeatingThresholdTemperature),
      this.unit.setTemperature,
    );
    this.pushTemperature(
      this.service.getCharacteristic(Characteristic.CoolingThresholdTemperature),
      this.unit.setTemperature,
    );

    if (this.fanService) {
      const target = this.fanService.getCharacteristic(Characteristic.TargetFanState);
      const validValues = this.hasAutoFan
        ? [Characteristic.TargetFanState.MANUAL, Characteristic.TargetFanState.AUTO]
        : [Characteristic.TargetFanState.MANUAL];
      const targetChanged = target.props.validValues?.length !== validValues.length ||
        validValues.some((value, index) => target.props.validValues?.[index] !== value);
      const rotation = this.fanService.getCharacteristic(Characteristic.RotationSpeed);
      const count = this.fanSpeeds.length;
      const maxValue = count > 0 ? 100 : 0;
      const minStep = count > 0 ? 100 / count : 1;
      const rotationChanged = rotation.props.maxValue !== maxValue || rotation.props.minStep !== minStep;
      if (targetChanged || rotationChanged) {
        let notified = false;
        const onConfiguration = (): void => { notified = true; };
        this.fanService.on("service-configurationChange", onConfiguration);
        try {
          if (targetChanged) {
            target.setProps({ validValues });
          }
          if (rotationChanged) {
            rotation.setProps({ minValue: 0, maxValue, minStep });
          }
        } finally {
          this.fanService.removeListener("service-configurationChange", onConfiguration);
        }
        // HAP in Homebridge 1.8 does not notify for setProps; remove when 1.8 support ends.
        if (!notified) {
          this.fanService.emit("service-configurationChange");
        }
      }
      const isAuto = this.unit.setFanSpeed === "Auto" && this.hasAutoFan;
      const fanActive =
        this.unit.power && !isAuto ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE;
      this.fanService.updateCharacteristic(Characteristic.Active, fanActive);
      this.fanService.updateCharacteristic(
        Characteristic.TargetFanState,
        isAuto ? Characteristic.TargetFanState.AUTO : Characteristic.TargetFanState.MANUAL,
      );
      const percent = isAuto ? 0 : getFanSpeedPercent(this.lastManualSpeed ?? null, this.fanSpeeds);
      if (percent !== null) {
        this.fanService.updateCharacteristic(Characteristic.RotationSpeed, percent);
      }
      if (this.swingEnabled) {
        this.fanService.updateCharacteristic(
          Characteristic.SwingMode,
          this.unit.vaneVerticalDirection === "Swing"
            ? Characteristic.SwingMode.SWING_ENABLED
            : Characteristic.SwingMode.SWING_DISABLED,
        );
      }
    }

    this.standbyService?.updateCharacteristic(Characteristic.On, this.unit.inStandbyMode);
  }

  protected planWrite(change: AtaChange, writes: ReadonlyArray<AtaChange>): PlannedWrite<AtaUnit> {
    const { id, capabilities } = this.unit;
    const calls: Array<() => Promise<void>> = [];
    const patch: Partial<AtaUnit> = {};

    const mode = change.target ? getAtaModeForTarget(change.target) : this.unit.operationMode;
    const { power, fanSpeed, explicitPowerOn } = this.resolveFanWrites(writes);
    const sendsPowerOn = power === true && (!this.unit.power || explicitPowerOn);

    if (sendsPowerOn && mode === null) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    if (sendsPowerOn) {
      // A power-on without the mode can fault multi-split outdoor units. The mode it carries is
      // recorded too, so a poll that lands meanwhile cannot leave a different mode in the state.
      calls.push(() => this.client.setAtaPower(id, true, mode ?? undefined));
      patch.power = true;
      if (mode !== null) {
        patch.operationMode = mode;
      }
    } else if (power === false) {
      calls.push(() => this.client.setAtaPower(id, false));
      patch.power = false;
    }
    if (mode !== null && mode !== this.unit.operationMode) {
      if (!sendsPowerOn) {
        calls.push(() => this.client.setAtaMode(id, mode));
      }
      patch.operationMode = mode;
    }

    const setpoint = this.requestedSetpoint(change, mode);
    if (setpoint !== undefined) {
      const temperature = normalizeSetpoint(
        setpoint,
        getAtaTemperatureRange(mode, capabilities),
        getAtaTemperatureStep(capabilities),
      );
      calls.push(() => this.client.setAtaTemperature(id, temperature));
      patch.setTemperature = temperature;
    }

    if (fanSpeed === "Auto" && !this.hasAutoFan) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    if (fanSpeed !== undefined) {
      calls.push(() => this.client.setAtaFanSpeed(id, fanSpeed));
      patch.setFanSpeed = fanSpeed;
    }

    if (change.swing !== undefined) {
      const direction = change.swing ? "Swing" : "Auto";
      calls.push(() => this.client.setAtaVaneVertical(id, direction));
      patch.vaneVerticalDirection = direction;
    }

    if (change.standby !== undefined) {
      const standby = change.standby;
      calls.push(() => this.client.setAtaStandby(id, standby));
      patch.inStandbyMode = standby;
    }

    return { calls, patch };
  }

  // Resolve same-write conflicts before combining separate actions. A suppressed slider
  // must never acquire the meaning or power intent of a later Manual selection.
  private resolveFanWrites(writes: ReadonlyArray<AtaChange>): { power?: boolean; fanSpeed?: AtaFanSpeed; explicitPowerOn: boolean } {
    let climatePower: boolean | undefined;
    let fanPower: boolean | undefined;
    let explicitPowerOn = false;
    let fanSpeed: AtaFanSpeed | undefined;
    let manualUnavailable = false;
    const speeds = this.fanSpeeds;
    let manual = speeds.some((speed) => speed === this.lastManualSpeed)
      ? this.lastManualSpeed : speeds[Math.ceil(speeds.length / 2) - 1];
    let currentSpeed = this.unit.setFanSpeed;
    const lastSliderAction = writes.findLastIndex((write) =>
      (write.rotationSpeed !== undefined && !(write.rotationSpeed === 0 &&
        (write.rotationAuto
          ? write.fanMode === "manual" || write.fanActive === true
          : write.power === true || write.fanActive === true))) ||
      write.fanMode === "auto" || write.power === false ||
      (write.fanActive === false && (write.fanAuto || write.power !== true)));
    for (const [index, original] of writes.entries()) {
      // Later slider, Auto, or Off actions supersede an earlier slider as a whole.
      // Keep independent climate and fan fields from the earlier writes.
      const write = index < lastSliderAction
        ? { ...original, rotationSpeed: undefined, rotationAuto: undefined }
        : original;
      const auto = write.fanMode === "auto" || (write.fanActive === false && write.fanAuto);
      const manualOn = write.fanActive === true;
      let nextPower: boolean | undefined;
      let nextSpeed: AtaFanSpeed | undefined;
      if (write.fanActive !== undefined && !write.fanAuto) {
        nextPower = write.fanActive;
      } else if (!auto && (manualOn || (write.rotationSpeed !== undefined && write.rotationSpeed > 0))) {
        nextPower = true;
      } else if (!auto && write.rotationSpeed === 0 && !write.rotationAuto) {
        nextPower = false;
      }
      nextPower = write.power ?? nextPower;
      if (nextPower !== false) {
        const needsManual = (manualOn && write.fanAuto) || write.fanMode === "manual" || (write.rotationSpeed ?? 0) > 0;
        if (auto || needsManual) {
          manualUnavailable = !auto && !!needsManual && speeds.length === 0;
        }
        if (auto) {
          nextSpeed = "Auto";
        } else if (write.rotationSpeed !== undefined && write.rotationSpeed > 0) {
          nextSpeed = getFanSpeedForPercent(write.rotationSpeed, this.fanSpeeds);
        } else if ((manualOn && write.fanAuto) || write.fanMode === "manual") {
          if (!this.fanSpeeds.some((speed) => speed === currentSpeed)) {
            nextSpeed = manual;
          }
        } else if (write.rotationSpeed === 0 && write.rotationAuto) {
          nextSpeed = "Auto";
        }
      }
      if (nextPower === false) {
        explicitPowerOn = false;
        manualUnavailable = false;
        fanSpeed = undefined;
        currentSpeed = this.unit.setFanSpeed;
      }
      if (nextPower !== false && (write.power === true || (write.fanActive === true && !write.fanAuto))) {
        explicitPowerOn = true;
      }
      if (write.power !== undefined) {
        climatePower = write.power;
        fanPower = undefined;
      } else if (nextPower !== undefined) {
        fanPower = nextPower;
      } else if (auto || (write.rotationSpeed === 0 && write.rotationAuto && !manualOn && write.fanMode !== "manual")) {
        // Auto cancels power implied by an earlier fan action, but never climate power.
        fanPower = undefined;
        explicitPowerOn = climatePower === true;
      }
      if (nextSpeed !== undefined) {
        if (nextSpeed === "Auto") {
          manualUnavailable = false;
        }
        fanSpeed = nextSpeed;
        currentSpeed = nextSpeed;
        if (nextSpeed !== "Auto") {
          manual = nextSpeed;
        }
      }
    }
    if (manualUnavailable) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return { power: fanPower ?? climatePower, fanSpeed, explicitPowerOn };
  }

  private configureHeaterCooler(): void {
    const { Characteristic } = this.api.hap;
    const { capabilities } = this.unit;
    const step = getAtaTemperatureStep(capabilities);
    const heatingRange = getAtaHeatingThresholdRange(capabilities);
    const coolingRange = getAtaCoolingThresholdRange(capabilities);

    this.bind(this.service.getCharacteristic(Characteristic.Active), (value) => ({
      power: value === Characteristic.Active.ACTIVE,
    }));
    this.bind(
      this.service
        .getCharacteristic(Characteristic.TargetHeaterCoolerState)
        .setProps({ validValues: this.allowedTargets.map((target) => this.toHapTarget(target)) }),
      (value) => ({ target: this.fromHapTarget(value) }),
    );
    this.bind(this.service.getCharacteristic(Characteristic.CurrentHeaterCoolerState));
    this.bind(this.service.getCharacteristic(Characteristic.CurrentTemperature));
    this.bind(
      this.service
        .getCharacteristic(Characteristic.HeatingThresholdTemperature)
        .setProps({ minValue: heatingRange.min, maxValue: heatingRange.max, minStep: step }),
      (value) => ({ heatingThreshold: Number(value) }),
    );
    this.bind(
      this.service
        .getCharacteristic(Characteristic.CoolingThresholdTemperature)
        .setProps({ minValue: coolingRange.min, maxValue: coolingRange.max, minStep: step }),
      (value) => ({ coolingThreshold: Number(value) }),
    );

    const displayUnits = this.service.getCharacteristic(Characteristic.TemperatureDisplayUnits);
    displayUnits.updateValue(Characteristic.TemperatureDisplayUnits.CELSIUS);
    this.bind(displayUnits);
  }

  private ensureFanService(): void {
    if (this.fanService || !this.config.enableFan || this.fanSpeeds.length === 0) {
      return;
    }
    const { capabilities } = this.unit;
    this.swingEnabled = this.config.enableSwing && (capabilities.hasSwing || capabilities.hasAirDirection);
    const fanName = toHapName(`${this.unit.name} Fan`, "Fan");
    // Reuse the untyped service so restored fan tiles keep their HomeKit identity.
    this.fanService = this.nameService(
      this.accessory.getService(this.api.hap.Service.Fanv2) ??
        this.accessory.addService(this.api.hap.Service.Fanv2, fanName),
      fanName,
    );
    this.configureFan();
  }

  private configureFan(): void {
    if (!this.fanService) {
      return;
    }
    const { Characteristic } = this.api.hap;
    const fanService = this.fanService;

    this.bind(fanService.getCharacteristic(Characteristic.Active), (value) =>
      ({ fanActive: value === Characteristic.Active.ACTIVE, fanAuto: this.hasAutoFan }),
    );
    this.bind(
      fanService.getCharacteristic(Characteristic.TargetFanState),
      (value) => ({ fanMode: this.hasAutoFan && value === Characteristic.TargetFanState.AUTO ? "auto" : "manual" }),
    );
    this.bind(
      fanService.getCharacteristic(Characteristic.RotationSpeed),
      (value) => ({ rotationSpeed: Number(value), rotationAuto: this.hasAutoFan }),
      FAN_SLIDER_QUIET_MS,
    );

    if (this.swingEnabled) {
      this.bind(fanService.getCharacteristic(Characteristic.SwingMode), (value) => ({
        swing: value === Characteristic.SwingMode.SWING_ENABLED,
      }));
    } else if (fanService.testCharacteristic(Characteristic.SwingMode)) {
      fanService.removeCharacteristic(fanService.getCharacteristic(Characteristic.SwingMode));
    }
  }

  private configureStandby(): void {
    if (this.standbyService) {
      this.bind(this.standbyService.getCharacteristic(this.api.hap.Characteristic.On), (value) => ({
        standby: value === true,
      }));
    }
  }

  private requestedSetpoint(change: AtaChange, mode: AtaOperationMode | null): number | undefined {
    switch (mode) {
      case "Heat":
        return change.heatingThreshold;
      case "Cool":
      case "Dry":
        return change.coolingThreshold;
      default:
        return getAutoSetpoint(change.heatingThreshold, change.coolingThreshold);
    }
  }

  private rememberManualSpeed(): void {
    if (!this.fanSpeeds.some((speed) => speed === this.lastManualSpeed)) {
      this.lastManualSpeed = undefined;
    }
    const speed = this.unit.setFanSpeed;
    if (speed !== null && this.fanSpeeds.includes(speed)) {
      this.lastManualSpeed = speed;
    }
  }
}
