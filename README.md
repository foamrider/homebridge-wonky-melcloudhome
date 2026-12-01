# homebridge-wonky-melcloudhome

> **Disclaimer:** This plugin was vibe-coded for personal use. There is no support, no guarantees, and no npm package. I made the code public in case someone finds it useful as a starting point for developing a proper plugin. Use at your own risk.

Homebridge platform plugin for Mitsubishi Electric [MELCloud Home](https://melcloudhome.com) devices. Exposes Air-to-Air (ATA) and Air-to-Water (ATW) heat pump units to Apple HomeKit via Homebridge. MELCloud Home is not the older MELCloud platform (`app.melcloud.com`); this plugin does not support that one.

The authentication and API patterns are based on the [andrew-blake/melcloudhome](https://github.com/andrew-blake/melcloudhome) Home Assistant integration (MIT licensed).

## Requirements

- Node.js 22.12 or later (22, 24, or 26)
- Homebridge 1.8 or later, including Homebridge 2

## Supported Devices

### Air-to-Air (ATA)
- **HeaterCooler**: power, mode (heat, cool, auto), target temperature, and room temperature. Temperature ranges and steps (0.5 °C or 1 °C) come from the unit. Dry mode shows as cool, fan mode as auto.
- **Fan** (optional): fan speed with one slider step per real speed (`20%`–`100%` for 5 speeds, where `20%` is Silent), auto fan speed when the unit has it, and swing for the vertical vane. On units with automatic fan speed, setting the fan to `0%` or turning the fan tile off switches to Auto without turning off the AC (use the climate tile for AC power); on units without automatic fan speed, turning the fan off turns the AC off.
- **Standby switch** (optional): toggles standby mode.

### Air-to-Water (ATW)
- **HeaterCooler**: zone 1 power, heat or cool mode (cool only on units with cooling), target and room temperature. Choosing heat keeps the zone's heating strategy (room temperature, flow temperature, or weather curve).
- **Hot water thermostat** (optional): tank target (40 to 60 °C) and current tank temperature.
- **DHW priority switch** (optional): forces hot water heating now.
- **Standby switch** (optional): toggles standby mode.

The ATW power button controls the whole heat pump. Turning it off also stops hot water heating.

## Installation

This plugin is **not published to npm**. To install it locally:

1. Build the plugin:
   ```bash
   npm ci
   npm run build
   ```

2. Copy the built files to your Homebridge server, then install from the local path inside the Homebridge environment:
   ```bash
   npm install /path/to/homebridge-wonky-melcloudhome
   ```

   For Docker-based setups, mount the directory and install from the mount point:
   ```bash
   docker exec <container> npm install /melcloudhome-homebridge
   ```

3. Restart Homebridge.

## Configuration

Add the platform to your Homebridge `config.json`:

```json
{
  "platform": "MelCloudHome",
  "email": "your@email.com",
  "password": "your-password"
}
```

Without an email and password, the plugin logs an error and stays inactive; the rest of Homebridge keeps running.

### Optional Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `pollingIntervalSeconds` | `60` | How often to poll device state, from 30 to 3600 seconds |
| `enableFan` | `true` | Expose fan speed and swing as a separate fan service (ATA only) |
| `enableSwing` | `true` | Enable vane swing control on the fan service (ATA only) |
| `enableStandby` | `false` | Expose a switch for standby mode |
| `enableDhw` | `true` | Expose the hot water thermostat and the DHW priority switch (ATW only) |

The Homebridge UI config schema is included for visual configuration. Turning an option off removes its service from HomeKit.

## How It Works

- Logs in with the MELCloud Home mobile app's OAuth flow (PKCE) and refreshes the token automatically. If MELCloud rejects the refresh token, the plugin logs in again with the configured email and password.
- Polls the state of all units, and refreshes early when the MELCloud Home WebSocket reports a change, for example one made in the MELCloud app.
- Sends one request per HomeKit action. A scene that turns a unit on and sets its mode and temperature is one request that carries the mode with the power-on.
- Shows a change in HomeKit as soon as MELCloud accepts it, and reads the state back 2 seconds later.
- Sends at most one request every 500 ms and gives up on a request after 15 seconds.

### When MELCloud Home is unavailable

- If the first login fails, the plugin retries with a growing delay: from 30 seconds up to 15 minutes, or up to 6 hours when MELCloud rejects the email or password. It never gives up.
- After two failed polls in a row, the accessories show "No Response" until MELCloud answers again. They never show old values as current.
- A unit that disappears from MELCloud Home shows "No Response". If it is still missing after 7 days, its accessory is removed.

## Development

```bash
npm ci
npm run check   # typecheck, lint, and tests
npm run build
```

Tests use Node's built-in test runner and never contact MELCloud Home. CI runs them on Node 22, 24, and 26 with Homebridge 2.5, 1.11, and 1.8.

## Upgrading From Earlier Versions

- Node.js 22.12 or later is now required.
- On units with automatic fan speed, setting the fan tile off or to `0%` switches the fan to Auto (and shows the fan tile as off) instead of turning the AC off; on units without automatic fan speed, the fan tile's power switch turns the AC off and on.
- The hot water target temperature now works across 40 to 60 °C.
- Choosing heat on an ATW zone no longer switches a weather-curve or flow-temperature zone to room-temperature mode.
- Services for options that are turned off are removed from HomeKit.

## Limitations

- No energy monitoring, outdoor temperature, or error state sensors
- No ATW zone 2 support
- No ATW flow temperature setpoints; the target temperature is the zone's room setpoint in every heating strategy
- Vertical vane control is limited to swing on and off (no positional control)
- No horizontal vane control
- No schedules, holiday mode, or frost protection
- The MELCloud Home auth/API flow may change again upstream, which could require future maintenance

## License

MIT
