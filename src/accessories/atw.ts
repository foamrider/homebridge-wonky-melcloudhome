import type { Service } from "homebridge";

import type { AccessoryDeps, AtwUnit } from "../types";
import {
  ATW_COOLING_STEP,
  ATW_TANK_RANGE,
  ATW_ZONE_RANGE,
  getAtwActivity,
  getAtwHeatingStep,
  getAtwZoneModeForTarget,
  isAtwCoolMode,
  normalizeSetpoint,
  toHapName,
} from "../utils/mapping";
import { UnitAccessory, type PlannedWrite } from "./shared";

/** The unit changes that one batch of HomeKit writes asks for. */
type AtwChange = {
  power?: boolean;
  target?: "heat" | "cool";
  heatingThreshold?: number;
  coolingThreshold?: number;
  tankTemperature?: number;
  forcedHotWater?: boolean;
  standby?: boolean;
};

export class AtwAccessory extends UnitAccessory<AtwUnit, AtwChange> {
  private readonly service: Service;
  private readonly hotWaterService?: Service;
  private readonly hotWaterPriorityService?: Service;
  private readonly standbyService?: Service;
  private readonly allowedTargets: Array<"heat" | "cool">;

  constructor(deps: AccessoryDeps<AtwUnit>) {
    super(deps, "Air-to-Water");
    const { Service } = this.api.hap;
    const { capabilities } = this.unit;

    this.allowedTargets = capabilities.hasCoolingMode ? ["heat", "cool"] : ["heat"];

    this.service =
      this.accessory.getService(Service.HeaterCooler) ??
      this.accessory.addService(Service.HeaterCooler);
    this.service.setCharacteristic(
      this.api.hap.Characteristic.Name,
      toHapName(this.unit.name, "Heat Pump"),
    );

    if (this.config.enableDhw && capabilities.hasHotWater) {
      this.hotWaterService = this.secondaryService(
        Service.Thermostat,
        "dhw",
        `${this.unit.name} Hot Water`,
        "Hot Water",
      );
      this.hotWaterPriorityService = this.secondaryService(
        Service.Switch,
        "dhwPriority",
        `${this.unit.name} DHW Priority`,
        "DHW Priority",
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
    this.removeServicesExcept([
      this.service,
      this.hotWaterService,
      this.hotWaterPriorityService,
      this.standbyService,
    ]);

    this.configureHeaterCooler();
    this.configureHotWater();
    this.configureSwitches();
    this.refreshCharacteristics();
  }

  protected refreshCharacteristics(): void {
    const { Characteristic } = this.api.hap;

    this.service.updateCharacteristic(
      Characteristic.Active,
      this.unit.power ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE,
    );
    this.service.updateCharacteristic(
      Characteristic.TargetHeaterCoolerState,
      this.toHapTarget(isAtwCoolMode(this.unit.operationModeZone1) ? "cool" : "heat"),
    );
    this.service.updateCharacteristic(
      Characteristic.CurrentHeaterCoolerState,
      this.toHapActivity(getAtwActivity(this.unit)),
    );
    this.pushTemperature(
      this.service.getCharacteristic(Characteristic.CurrentTemperature),
      this.unit.roomTemperatureZone1,
    );
    this.pushTemperature(
      this.service.getCharacteristic(Characteristic.HeatingThresholdTemperature),
      this.unit.setTemperatureZone1,
    );
    this.pushTemperature(
      this.service.getCharacteristic(Characteristic.CoolingThresholdTemperature),
      this.unit.setTemperatureZone1,
    );

    if (this.hotWaterService) {
      this.hotWaterService.updateCharacteristic(
        Characteristic.CurrentHeatingCoolingState,
        this.unit.operationStatus === "HotWater"
          ? Characteristic.CurrentHeatingCoolingState.HEAT
          : Characteristic.CurrentHeatingCoolingState.OFF,
      );
      this.pushTemperature(
        this.hotWaterService.getCharacteristic(Characteristic.CurrentTemperature),
        this.unit.tankWaterTemperature,
      );
      this.pushTemperature(
        this.hotWaterService.getCharacteristic(Characteristic.TargetTemperature),
        this.unit.setTankWaterTemperature,
      );
    }

    this.hotWaterPriorityService?.updateCharacteristic(
      Characteristic.On,
      this.unit.forcedHotWaterMode,
    );
    this.standbyService?.updateCharacteristic(Characteristic.On, this.unit.inStandbyMode);
  }

  protected planWrite(change: AtwChange): PlannedWrite<AtwUnit> {
    const { id, capabilities } = this.unit;
    const calls: Array<() => Promise<void>> = [];
    const patch: Partial<AtwUnit> = {};

    if (change.power !== undefined) {
      const power = change.power;
      calls.push(() => this.client.setAtwPower(id, power));
      patch.power = power;
    }

    const newMode = change.target
      ? getAtwZoneModeForTarget(change.target, this.unit.operationModeZone1)
      : null;
    if (newMode !== null) {
      calls.push(() => this.client.setAtwMode(id, newMode));
      patch.operationModeZone1 = newMode;
    }

    const cooling = isAtwCoolMode(newMode ?? this.unit.operationModeZone1);
    const setpoint = cooling ? change.coolingThreshold : change.heatingThreshold;
    if (setpoint !== undefined) {
      const temperature = normalizeSetpoint(
        setpoint,
        ATW_ZONE_RANGE,
        cooling ? ATW_COOLING_STEP : getAtwHeatingStep(capabilities),
      );
      calls.push(() => this.client.setAtwZoneTemperature(id, temperature));
      patch.setTemperatureZone1 = temperature;
    }

    if (change.tankTemperature !== undefined) {
      const temperature = normalizeSetpoint(
        change.tankTemperature,
        ATW_TANK_RANGE,
        getAtwHeatingStep(capabilities),
      );
      calls.push(() => this.client.setAtwTankTemperature(id, temperature));
      patch.setTankWaterTemperature = temperature;
    }

    if (change.forcedHotWater !== undefined) {
      const enabled = change.forcedHotWater;
      calls.push(() => this.client.setAtwForcedHotWater(id, enabled));
      patch.forcedHotWaterMode = enabled;
    }

    if (change.standby !== undefined) {
      const standby = change.standby;
      calls.push(() => this.client.setAtwStandby(id, standby));
      patch.inStandbyMode = standby;
    }

    return { calls, patch };
  }

  private configureHeaterCooler(): void {
    const { Characteristic } = this.api.hap;
    const heatingStep = getAtwHeatingStep(this.unit.capabilities);

    this.bind(this.service.getCharacteristic(Characteristic.Active), (value) => ({
      power: value === Characteristic.Active.ACTIVE,
    }));
    this.bind(
      this.service.getCharacteristic(Characteristic.TargetHeaterCoolerState).setProps({
        validValues: this.allowedTargets.map((target) => this.toHapTarget(target)),
      }),
      (value) => ({ target: this.fromHapTarget(value) === "cool" ? "cool" : "heat" }),
    );
    this.bind(this.service.getCharacteristic(Characteristic.CurrentHeaterCoolerState));
    this.bind(this.service.getCharacteristic(Characteristic.CurrentTemperature));
    this.bind(
      this.service.getCharacteristic(Characteristic.HeatingThresholdTemperature).setProps({
        minValue: ATW_ZONE_RANGE.min,
        maxValue: ATW_ZONE_RANGE.max,
        minStep: heatingStep,
      }),
      (value) => ({ heatingThreshold: Number(value) }),
    );
    this.bind(
      this.service.getCharacteristic(Characteristic.CoolingThresholdTemperature).setProps({
        minValue: ATW_ZONE_RANGE.min,
        maxValue: ATW_ZONE_RANGE.max,
        minStep: ATW_COOLING_STEP,
      }),
      (value) => ({ coolingThreshold: Number(value) }),
    );

    const displayUnits = this.service.getCharacteristic(Characteristic.TemperatureDisplayUnits);
    displayUnits.updateValue(Characteristic.TemperatureDisplayUnits.CELSIUS);
    this.bind(displayUnits);
  }

  private configureHotWater(): void {
    if (!this.hotWaterService) {
      return;
    }
    const { Characteristic } = this.api.hap;
    const service = this.hotWaterService;

    this.bind(
      service.getCharacteristic(Characteristic.TargetTemperature).setProps({
        minValue: ATW_TANK_RANGE.min,
        maxValue: ATW_TANK_RANGE.max,
        minStep: getAtwHeatingStep(this.unit.capabilities),
      }),
      (value) => ({ tankTemperature: Number(value) }),
    );
    this.bind(service.getCharacteristic(Characteristic.CurrentTemperature));
    this.bind(service.getCharacteristic(Characteristic.CurrentHeatingCoolingState));

    const targetState = service
      .getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .setProps({ validValues: [Characteristic.TargetHeatingCoolingState.HEAT] });
    targetState.updateValue(Characteristic.TargetHeatingCoolingState.HEAT);
    this.bind(targetState);

    const displayUnits = service.getCharacteristic(Characteristic.TemperatureDisplayUnits);
    displayUnits.updateValue(Characteristic.TemperatureDisplayUnits.CELSIUS);
    this.bind(displayUnits);
  }

  private configureSwitches(): void {
    const { Characteristic } = this.api.hap;
    if (this.hotWaterPriorityService) {
      this.bind(this.hotWaterPriorityService.getCharacteristic(Characteristic.On), (value) => ({
        forcedHotWater: value === true,
      }));
    }
    if (this.standbyService) {
      this.bind(this.standbyService.getCharacteristic(Characteristic.On), (value) => ({
        standby: value === true,
      }));
    }
  }
}
