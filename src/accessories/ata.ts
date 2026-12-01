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
  private readonly fanService?: Service;
  private readonly swingEnabled: boolean;
  private readonly standbyService?: Service;
  private readonly allowedTargets: HeaterCoolerTarget[];
  private readonly fanSpeeds: AtaFanSpeed[];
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
    this.fanSpeeds = getNumberedFanSpeeds(capabilities.numberOfFanSpeeds);
    this.swingEnabled =
      this.config.enableSwing && (capabilities.hasSwing || capabilities.hasAirDirection);

    this.service =
      this.accessory.getService(Service.HeaterCooler) ??
      this.accessory.addService(Service.HeaterCooler);
    this.service.setCharacteristic(
      this.api.hap.Characteristic.Name,
      toHapName(this.unit.name, "Air Conditioner"),
    );

    if (this.config.enableFan && this.fanSpeeds.length > 0) {
      // No subtype, as the plugin always created the fan, so existing fan tiles keep their room.
      const fanName = toHapName(`${this.unit.name} Fan`, "Fan");
      this.fanService = this.nameService(
        this.accessory.getService(Service.Fanv2) ?? this.accessory.addService(Service.Fanv2, fanName),
        fanName,
      );
    }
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
    this.configureFan();
    this.configureStandby();
    this.refreshCharacteristics();
  }

  protected refreshCharacteristics(): void {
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
      if (target.props.validValues?.length !== validValues.length ||
          validValues.some((value, index) => target.props.validValues?.[index] !== value)) {
        target.setProps({ validValues });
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

  protected planWrite(change: AtaChange, fieldWriteIds: ReadonlyMap<string, number>): PlannedWrite<AtaUnit> {
    const { id, capabilities } = this.unit;
    const calls: Array<() => Promise<void>> = [];
    const patch: Partial<AtaUnit> = {};

    const mode = change.target ? getAtaModeForTarget(change.target) : this.unit.operationMode;
    const fan = this.resolveFanChange(change, fieldWriteIds);
    const fanWriteId = Math.max(...["fanMode", "fanActive", "rotationSpeed"].map((field) => fieldWriteIds.get(field) ?? -1));
    const powerWriteId = fieldWriteIds.get("power") ?? -1;
    const fanPower = this.impliedFanPower(fan);
    const power = fanPower !== undefined && fanWriteId > powerWriteId
      ? fanPower : change.power ?? fanPower;

    if (power === true && mode === null) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    if (power === true && (!this.unit.power || change.power === true)) {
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
      if (power !== true || (this.unit.power && change.power !== true)) {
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

    const requestedSpeed = this.requestedFanSpeed(fan);
    const laterAuto = requestedSpeed === "Auto" && fanWriteId > powerWriteId;
    const fanSpeed = power === false && !laterAuto ? undefined : requestedSpeed;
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

  // Resolve complete writes at dispatch; clearing fields while they arrive loses commands
  // when another characteristic in the same HomeKit write overrides the first one.
  private resolveFanChange(change: AtaChange, ids: ReadonlyMap<string, number>): AtaChange {
    const fields = ["fanMode", "fanActive", "rotationSpeed"] as const;
    const latest = Math.max(...fields.map((field) => ids.get(field) ?? -1));
    const mode = ids.get("fanMode") === latest ? change.fanMode : undefined;
    const active = ids.get("fanActive") === latest ? change.fanActive : undefined;
    const rotationId = ids.get("rotationSpeed") ?? -1;
    const compatible = (mode === "manual" || active === true) &&
      (change.rotationSpeed !== undefined && (change.rotationSpeed > 0 || !change.rotationAuto));
    const interrupted = fields.some((field) => {
      const id = ids.get(field) ?? -1;
      return id > rotationId && id < latest;
    });
    return {
      fanMode: mode,
      fanActive: active,
      rotationSpeed: rotationId === latest || (compatible && !interrupted) ? change.rotationSpeed : undefined,
      rotationAuto: change.rotationAuto,
    };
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

  private configureFan(): void {
    if (!this.fanService) {
      return;
    }
    const { Characteristic } = this.api.hap;
    const fanService = this.fanService;

    this.bind(fanService.getCharacteristic(Characteristic.Active), (value) =>
      this.hasAutoFan
        ? { fanActive: value === Characteristic.Active.ACTIVE }
        : { power: value === Characteristic.Active.ACTIVE },
    );
    this.bind(
      fanService.getCharacteristic(Characteristic.TargetFanState).setProps({
        validValues: this.hasAutoFan
          ? [Characteristic.TargetFanState.MANUAL, Characteristic.TargetFanState.AUTO]
          : [Characteristic.TargetFanState.MANUAL],
      }),
      (value) => ({ fanMode: this.hasAutoFan && value === Characteristic.TargetFanState.AUTO ? "auto" : "manual" }),
    );
    this.bind(
      fanService
        .getCharacteristic(Characteristic.RotationSpeed)
        .setProps({ minValue: 0, maxValue: 100, minStep: 100 / this.fanSpeeds.length }),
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

  private impliedFanPower(change: AtaChange): boolean | undefined {
    if (change.fanMode === "auto" || change.fanActive === false) {
      return undefined;
    }
    if (change.fanActive === true || (change.rotationSpeed !== undefined && change.rotationSpeed > 0)) {
      return true;
    }
    if (change.rotationSpeed === 0 && !change.rotationAuto) {
      return false;
    }
    return undefined;
  }

  private requestedFanSpeed(change: AtaChange): AtaFanSpeed | undefined {
    if (change.fanMode === "auto" || change.fanActive === false) {
      return "Auto";
    }
    if (change.rotationSpeed !== undefined && change.rotationSpeed > 0) {
      return getFanSpeedForPercent(change.rotationSpeed, this.fanSpeeds);
    }
    if (change.fanActive === true || change.fanMode === "manual") {
      return this.fanSpeeds.some((speed) => speed === this.unit.setFanSpeed) ? undefined
        : this.lastManualSpeed ?? this.fanSpeeds[Math.ceil(this.fanSpeeds.length / 2) - 1];
    }
    return change.rotationSpeed === 0 && change.rotationAuto ? "Auto" : undefined;
  }

  private rememberManualSpeed(): void {
    const speed = this.unit.setFanSpeed;
    if (speed !== null && this.fanSpeeds.includes(speed)) {
      this.lastManualSpeed = speed;
    }
  }
}
