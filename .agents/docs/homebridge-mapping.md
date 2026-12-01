# HomeKit mapping

How the plugin maps MELCloud Home units to HomeKit services. Code: `src/accessories/` (`shared.ts`, `ata.ts`, `atw.ts`) and the pure helpers in `src/utils/mapping.ts`. API values and ranges: `melcloudhome-reference-notes.md`.

## Accessory shape

- One accessory per unit. The UUID comes from the MELCloud Home unit id, so HomeKit identity survives restarts and renames.
- Accessory and service names keep what HAP 2.x accepts: letters, digits, spaces, and common punctuation (`' ’ & ! . _ : ; ( ) / , -`) in the middle, and a letter or digit at both ends; other characters become spaces. HAP 0.x does not check names. A cached accessory whose name HAP rejects is renamed once, because HAP warns about it at every start and the Home app may refuse it. Homebridge 1.8 has no rename API, so there the old name stays.
- AccessoryInformation: Manufacturer `Mitsubishi Electric`, Model `Air-to-Air` or `Air-to-Water`, SerialNumber = unit id.
- Secondary services get a HomeKit-safe `Name` (letters, digits, spaces, apostrophes) and, once, a `ConfiguredName`, so a name the user sets in the Home app survives restarts.
- The ATA fan service has no subtype (as it always had); the other secondary services use the subtypes `standby`, `dhw`, and `dhwPriority`.
- Services that the config or the unit's capabilities disable are removed from cached accessories, so no tile stays without handlers.

## Reachability

An accessory answers "No Response" (`SERVICE_COMMUNICATION_FAILURE`):
- for a cached accessory, until the first poll that returns its unit;
- after 2 consecutive failed polls, until the next successful one;
- while its unit is missing from a successful poll. After 7 days missing, the accessory is removed.

AccessoryInformation stays readable.

## Writes

- HAP starts the handlers of one HomeKit write in the same tick. The accessory plans all of them together and starts the client calls in one tick; the client sends them as one PUT.
- The fan speed slider waits until it has been still for 500 ms, but never more than 1 s after its first move, so a drag sends one speed and a long drag still sends promptly. The batch keeps only the slider's last position.
- Batches for one accessory are planned one at a time, against the state the previous batch left, so an action made during a slow request is not mistaken for "no change". A batch still unplanned 1.5 s after its first change fails at that moment instead of being sent after HomeKit has given up on it, and a later action starts a new batch with its own 1.5 s.
- Within one HomeKit write (a scene, or Siri setting several characteristics), explicit Active and fan mode values win over the fan slider, whatever the order. Across separate actions in one batch the later one wins: a slider move replaces Active and fan mode values from an earlier write, and Auto replaces an earlier slider position. The queue retains up to 128 complete HomeKit writes per batch. It resolves conflicts within each write before combining the writes in order, and rejects additional writes when that bound is reached.
- Values are rounded to the unit's step and kept inside the safe range before they are sent.
- After a successful write, the accessory updates its state at once and asks for a refresh 2 s later. A poll that was requested before the write does not overwrite the new state.
- A failed write leaves the state unchanged and answers `SERVICE_COMMUNICATION_FAILURE`.
- A write that the current mode does not use (for example the cooling threshold in Heat mode) sends nothing and the value snaps back.

## Air-to-air (ATA)

HeaterCooler:
- `Active` is unit power. A power-on carries the current mode. If no mode is known and the write supplies no target mode, it fails without sending a command.
- `TargetHeaterCoolerState`: Heat is HEAT; Cool and Dry are COOL; Automatic, Fan, and unknown modes are AUTO. Valid values come from `hasHeatOperationMode`, `hasCoolOperationMode`, and `hasAutoOperationMode`.
- `CurrentHeaterCoolerState` is inferred, because MELCloud Home reports no compressor state: off is INACTIVE; Heat is HEATING below the setpoint; Cool and Dry are COOLING above it; Automatic uses a 0.5 °C dead band; everything else is IDLE.
- Thresholds: the heating threshold covers the Heat and Automatic ranges, the cooling threshold the Cool/Dry and Automatic ranges. The step is 0.5 °C with `hasHalfDegreeIncrements`, otherwise 1 °C. A write uses the threshold of the current mode; in Automatic, two thresholds in one write send their midpoint.
- Ranges use the capability values only when they lie inside the safe envelope: Heat 10 to 31 °C, other modes 16 to 31 °C.

Fanv2 (with `enableFan` and `numberOfFanSpeeds` > 0):
- `RotationSpeed` has one step per numbered speed (100 / N) and maps to `One` to `N` (on 5-speed units, `20 %` is `One` / Silent and `40 %`–`100 %` are `Two`–`Five`). Selecting a manual speed while the AC is off turns the AC on with mode and speed in one request.
- On units with `hasAutomaticFanSpeed`: `Active = INACTIVE` and `RotationSpeed = 0 %` set `setFanSpeed` to `Auto` and never turn the AC off (AC power stays on `HeaterCooler`). In `Auto`, the fan shows `Active = INACTIVE`, `RotationSpeed = 0 %`, and `TargetFanState = AUTO`; turning the fan on or switching `TargetFanState` to `MANUAL` resumes the last manual speed (and turns an off AC on if `Active` was turned on).
- Auto support, manual speed count, and allowed fan modes follow the latest explicit capability report. Swing capability flags are retained across partial polls and applied when the fan service is created; changing them after creation requires a Homebridge restart. Later responses that omit or invalidate these fields retain the previous report; the initial response still uses defaults when needed. A later, separate Auto selection survives an earlier queued AC power-off; AC power-off in the same HomeKit write suppresses fan speed changes. A Manual selection preserves a compatible pending numbered slider speed.
- On units without `hasAutomaticFanSpeed`: `TargetFanState` allows only `MANUAL`, `Active` mirrors unit power, and `0 %` turns the AC off.
- `SwingMode` (with `enableSwing` and `hasSwing` or `hasAirDirection`): on sets the vertical vane to `Swing`, off sets it to `Auto`.

Switch `Standby` (with `enableStandby` and `hasStandby`): `inStandbyMode`.

## Air-to-water (ATW)

HeaterCooler (zone 1):
- `Active` is heat pump power. Off stops the whole heat pump, hot water included.
- `TargetHeaterCoolerState`: HEAT, or HEAT and COOL with `hasCoolingMode`. HEAT keeps the zone's heat strategy (room, flow, or curve). COOL selects `CoolFlowTemperature` from a flow mode, otherwise `CoolRoomTemperature`; leaving cooling selects `HeatFlowTemperature` from `CoolFlowTemperature`, otherwise `HeatRoomTemperature`. No mode is written when the zone is already in the requested family.
- `CurrentHeaterCoolerState` comes from the status setting: `Heating` is HEATING, `Cooling` is COOLING, anything else (Stop, HotWater, FreezeStat) is IDLE; off is INACTIVE.
- Thresholds: 10 to 30 °C. The heating step is 0.5 °C with `hasHalfDegrees`, otherwise 1 °C; the cooling step is 1 °C. A write sets the zone's room setpoint, also in flow and curve modes.

Thermostat `Hot Water` (with `enableDhw` and `hasHotWater`):
- `TargetTemperature` 40 to 60 °C, step from `hasHalfDegrees`; `CurrentTemperature` is the tank temperature.
- `TargetHeatingCoolingState` allows only HEAT. `CurrentHeatingCoolingState` is HEAT while the status is `HotWater`, otherwise OFF.

Switch `DHW Priority` (with the hot water thermostat): `forcedHotWaterMode`.

Switch `Standby` (with `enableStandby` and `hasStandby`): `inStandbyMode`.

## Not exposed

Zone 2, flow-temperature setpoints, the horizontal vane, energy, outdoor temperature, the unit error state, schedules, and holiday or frost protection.
