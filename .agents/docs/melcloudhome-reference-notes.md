# Overview
This document summarizes the MELCloud Home API behavior that the Homebridge plugin now targets after migrating away from the legacy `melcloudhome.com` browser session flow.

The current plugin uses the MELCloud Home mobile BFF API with OAuth 2.0 PKCE authentication. The notes below are based on the `andrew-blake/melcloudhome` reference integration plus the current plugin implementation in this repository.

## Example: current request flow

```text
Homebridge start
  -> OAuth PKCE login against auth.melcloudhome.com
  -> Bearer token acquired
  -> GET https://mobile.bff.melcloudhome.com/context
  -> map ATA / ATW units into existing HomeKit accessories
  -> PUT https://mobile.bff.melcloudhome.com/ataunit/{id}
  -> PUT https://mobile.bff.melcloudhome.com/atwunit/{id}
```

# Logical Branching

## Branch: Fresh login
The plugin performs OAuth PKCE login via `auth.melcloudhome.com`, including PAR, Cognito credential submission, callback extraction, and token exchange.

## Branch: Access token expired
The plugin tries refresh-token recovery first. If refresh fails for auth reasons, it falls back to a full login using the configured email/password.

## Branch: API returns HTML instead of JSON
Treat this as an auth/session problem, not as a successful response. This protects HomeKit from false “command succeeded” states.

## Branch: API returns 429
Treat this as rate limiting. Keep cached accessories and avoid retry storms.

## Branch: API returns 5xx
Treat this as MELCloud Home service unavailability. Keep cached accessories and surface a clear error.

# Data Flow
1. Platform reads `email`, `password`, and polling config.
2. `MelCloudAuth` performs OAuth PKCE login against the MELCloud Home auth stack.
3. `MelCloudClient` sends bearer-token requests to the mobile BFF API.
4. `GET /context` returns owned and guest buildings.
5. ATA and ATW units are mapped into the plugin’s stable `AtaUnit` / `AtwUnit` shapes.
6. Accessory handlers continue using the same high-level methods (`setAtaPower`, `setAtwMode`, etc.).
7. Polling refreshes state and updates cached HomeKit accessories.

# Configuration

## Base URLs
- API base: `https://mobile.bff.melcloudhome.com`
- Auth base: `https://auth.melcloudhome.com`

## OAuth constants
- Client id: `homemobile`
- Redirect URI: `melcloudhome://`
- Scopes: `openid profile email offline_access IdentityServerApi`

## User agents
- API/auth requests use a mobile-app user agent
- Cognito credential submission uses an iPhone Safari-like user agent

## Existing Homebridge config
The plugin still uses the same Homebridge config keys:
- `email`
- `password`
- `pollingIntervalSeconds`
- `enableFan`
- `enableSwing`
- `enableStandby`
- `enableDhw`

# API Reference Notes

## Discovery
- `GET /context`
- Returns:
  - `buildings[]`
  - `guestBuildings[]`
  - `airToAirUnits[]`
  - `airToWaterUnits[]`
- Device state is still exposed through `settings[]` name/value pairs.

## ATA control
- `PUT /monitor/ataunit/{unit_id}`
- Send a full payload with unchanged fields set to `null`.

Important fields:
- `power`
- `operationMode`
- `setTemperature`
- `setFanSpeed`
- `vaneVerticalDirection`
- `vaneHorizontalDirection`
- `temperatureIncrementOverride`
- `inStandbyMode`

## ATW control
- `PUT /monitor/atwunit/{unit_id}`
- Send a full payload with unchanged fields set to `null`.

Important fields:
- `power`
- `setTankWaterTemperature`
- `forcedHotWaterMode`
- `setTemperatureZone1`
- `setTemperatureZone2`
- `operationModeZone1`
- `operationModeZone2`
- `inStandbyMode`
- `setHeatFlowTemperatureZone1`
- `setCoolFlowTemperatureZone1`
- `setHeatFlowTemperatureZone2`
- `setCoolFlowTemperatureZone2`

# Parsing Notes
- Many values still arrive as strings, including booleans and numbers.
- ATA `SetFanSpeed` and `VaneVerticalDirection` may need normalization.
- Guest buildings must be merged into discovery.
- Accessory UUID generation should continue using the MELCloud Home unit id to preserve HomeKit identity.

# Warnings
- The old `melcloudhome.com/api/...` browser-session flow should be treated as obsolete for this plugin.
- OAuth/Cognito HTML parsing is brittle by nature; keep auth parsing isolated and defensive.
- Avoid retrying blindly on `429` or `5xx` responses.
- Keep cached accessories during transient API failures so HomeKit identities do not flap.
