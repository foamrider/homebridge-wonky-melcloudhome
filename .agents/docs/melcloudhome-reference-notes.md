# Overview
This document summarizes how the MELCloud Home API behaves and how this Homebridge plugin uses it.

The plugin uses the MELCloud Home mobile BFF API with OAuth 2.0 PKCE authentication. MELCloud Home (`melcloudhome.com`) is not the legacy MELCloud platform (`app.melcloud.com`). The facts below come from the `andrew-blake/melcloudhome` Home Assistant integration (commit `8cfaf783d3ceec5bbcd7f2c622bf025fd6c9a618`, v2.6.4) and its documented hardware observations, plus other MELCloud Home clients noted under Sources.

## Example: request flow

```text
Homebridge start
  -> OAuth PKCE login against auth.melcloudhome.com (PAR, Cognito form, token exchange)
  -> GET  https://mobile.bff.melcloudhome.com/context          (poll, default every 60 s)
  -> map ATA / ATW units into HomeKit accessories
  -> PUT  https://mobile.bff.melcloudhome.com/monitor/ataunit/{id}   (one request per HomeKit write)
  -> PUT  https://mobile.bff.melcloudhome.com/monitor/atwunit/{id}
  -> GET  WS_HASH_URL (bearer) -> wss://ws.melcloudhome.com/?hash=<hash>  (change notifications)
```

# Plugin Behavior

## Login and tokens (`src/client/auth.ts`, `src/client/melcloud.ts`)
- Token refresh and login are single-flight: concurrent requests share one refresh, and a failed refresh never clears tokens from a newer one.
- A transient refresh failure (network, timeout, 408, 429, 5xx) keeps the refresh token. A rejected refresh token (HTTP 400 or 401) leads to a full login with the stored credentials.
- During login, only Cognito rejecting the form counts as bad credentials (`MelCloudCredentialsError`); 408, 429, 5xx, network errors, and timeouts are transient.

## Requests (`src/utils/http.ts`, `src/utils/pacer.ts`)
- One serialized queue with 500 ms between requests, a 15 s timeout per request, and a 2 MiB response limit enforced while reading. The push credential request has its own queue and a 5 s timeout, so a stalled push service never holds up control writes.
- Control writes for one unit that start within 10 ms of each other go out as one PUT. The two vane axes never share a request. A write that is not sent within 6.5 s fails and is dropped. With the accessory's 1.5 s planning budget, nothing is sent after HAP's 9 s write timeout, so HomeKit never sees a late change.
- Only 2xx is success. 401 and 403 start one token recovery and one retry.

## Polling and push (`src/platform.ts`, `src/refresh.ts`, `src/backoff.ts`, `src/client/push.ts`)
- The first login runs at startup and is retried forever: transient failures wait 30 s doubling to 15 min, rejected credentials 15 min doubling to 6 h, both with +/-20 % jitter, and never less than a `Retry-After` (capped at 1 h).
- `/context` is polled every `pollingIntervalSeconds`, one poll at a time. A write or a push frame requests a refresh 2 s later; requests wait for an active backoff. Failed polls back off like the login.
- After 2 consecutive failed polls, every accessory answers "No Response" until the next successful poll.
- A unit missing from a successful, non-empty poll keeps its accessory, answers "No Response", and gets `missingSince` in the accessory context. After 7 days of absence the accessory is removed. An empty unit list changes nothing.
- The push listener starts after the first login, gets a fresh hash for every connection (the hash request uses only a still-valid token and never refreshes or logs in, so push retries cause no sign-in traffic), reconnects after 5 s doubling to 300 s (+/-20 %), resets that delay after a session of at least 60 s, and replaces a session older than 135 min (presumed dead, since the server ends sessions at about 2 h).

## Configuration (`src/config.ts`, `config.schema.json`)
- `email` and `password` are required. Without them the plugin logs one error and stays inactive; it never throws, because a throw in the platform constructor stops the whole bridge.
- `pollingIntervalSeconds`: 30 to 3600, default 60. `enableFan`, `enableSwing`, `enableDhw` default to true, `enableStandby` to false. An invalid value falls back to the default with a warning.
- HomeKit mapping: see `homebridge-mapping.md`.

# API Reference Notes

## Authentication and tokens
- IdentityServer at `auth.melcloudhome.com` federates to one AWS Cognito user pool (eu-west-1).
- Flow: `POST /connect/par` (201, `request_uri`) -> `GET /connect/authorize` redirects to the Cognito `/login` page -> extract `_csrf` -> `POST` the form (`_csrf`, `username`, `password`, `cognitoAsfData=""`) -> redirects end at `melcloudhome://?code=...&state=...`, or at a page that links `/connect/authorize/callback?...` -> `POST /connect/token` with the code and PKCE verifier.
- Public client `homemobile`, redirect URI `melcloudhome://`, scopes `openid profile email offline_access IdentityServerApi`.
- Access tokens are JWTs that last 3600 s. Refresh tokens are opaque, single-use, and rotate. Two refreshes with the same token make the second fail with HTTP 400.
- MELCloud revokes a whole refresh-token chain every few weeks (measured at 18.5, 22.4, and over 23.6 days). Recovery needs a full login with the stored password.
- The sign-in endpoints throttle with HTTP 429. A 429 during login means "try later", not "bad credentials".
- API and auth requests use the mobile app user agent `MonitorAndControl.App.Mobile/52 CFNetwork/3860.400.51 Darwin/25.3.0`. The Cognito form post uses an iPhone Safari user agent.

## Discovery
- `GET /context` returns `buildings[]` and `guestBuildings[]`. Each building holds `airToAirUnits[]` and `airToWaterUnits[]`.
- Bodies are JSON sent as `text/plain`.
- A unit has `id` (UUID), `givenDisplayName` (can contain line breaks), `settings[]` of `{name, value}` strings, and `capabilities{}`.

## Control semantics
- `PUT /monitor/ataunit/{id}` and `PUT /monitor/atwunit/{id}` take every key. Send `null` for keys that do not change.
- Success is HTTP 200 with an empty body. It means "accepted", not "applied".
- The cloud answers 200 for writes that fail validation and drops them. Never send values outside the ranges and steps below.
- A second command that reaches the same unit about 0.5 s after the first can be accepted by the cloud and ignored by the device (seen three times on hardware). Send fields that change together in one request.
- An ATA power-on with `operationMode: null` can fault a multi-split outdoor unit. Send the current mode with a power-on.
- Both vane axes in one request, on a unit without horizontal vanes, apply neither. Never send `vaneVerticalDirection` and `vaneHorizontalDirection` together.
- After a write, `/context` reflects the cloud's copy at once; the unit's own report can correct it 30 to 60 s later.

## ATA control
Keys: `power`, `operationMode`, `setTemperature`, `setFanSpeed`, `vaneVerticalDirection`, `vaneHorizontalDirection`, `temperatureIncrementOverride` (always `null`), `inStandbyMode`.

## ATW control
Keys: `power`, `setTankWaterTemperature`, `forcedHotWaterMode`, `setTemperatureZone1`, `setTemperatureZone2`, `operationModeZone1`, `operationModeZone2`, `inStandbyMode`, `setHeatFlowTemperatureZone1`, `setCoolFlowTemperatureZone1`, `setHeatFlowTemperatureZone2`, `setCoolFlowTemperatureZone2`.
- `power` switches the whole heat pump, hot water included.
- `forcedHotWaterMode: true` heats the tank now and pauses zone heating until the tank reaches its target.

## Values and ranges
- ATA modes: `Heat`, `Cool`, `Automatic`, `Dry`, `Fan`.
- ATA fan speeds: `Auto`, `One` to `Five`. `numberOfFanSpeeds` (0 to 5) gives how many a unit has; `hasAutomaticFanSpeed` says whether `Auto` exists.
- Vertical vane: `Auto`, `Swing`, `One` to `Five`. Horizontal vane uses British spelling: `Left`, `LeftCentre`, `Centre`, `RightCentre`, `Right`, `Auto`, `Swing`.
- `/context` can return numeric strings for fan speed and vane (`"0"` = Auto, `"1"` to `"5"`, vane `"7"` = Swing).
- Temperature step: 0.5 °C only with `hasHalfDegreeIncrements` (ATA) or `hasHalfDegrees` (ATW heating), otherwise 1.0 °C. ATW cooling always uses 1.0 °C.
- Safe ranges: ATA Heat 10 to 31 °C; Cool, Dry, and Automatic 16 to 31 °C; ATW zone 10 to 30 °C; ATW hot water tank 40 to 60 °C. ATW capability ranges are unreliable (`minSetTankTemperature` can be 0).
- ATW zone modes: `HeatRoomTemperature`, `HeatFlowTemperature`, `HeatCurve`, and with `hasCoolingMode` `CoolRoomTemperature`, `CoolFlowTemperature`. There is no `CoolCurve`.
- ATW `OperationMode` setting is read-only status: `Stop`, `HotWater`, `Heating`, `Cooling`, `FreezeStat`.

## Push
- `GET WS_HASH_URL` (an AWS Lambda URL) with the bearer token returns `{"hash": "...", "userId": "..."}`.
- `wss://ws.melcloudhome.com/?hash=<hash>` is authenticated only by the hash. The client sends no frames.
- Frames are JSON arrays such as `[{"messageType":"unitStateChanged","Data":{"id":"<unit id>","settings":[...]}}]`. `Data` and `data` casing varies, and values are typed inconsistently. Other types: `unitCommunicationLost`, `unitCommunicationRestored`.
- Use frames only to learn which unit changed, then read `/context`.
- The server closes every connection after about 2 hours (close code 1006 or 1001). Reconnecting is normal.

## Rate limits
- None are published, and the reference never recorded an API 429.
- Clients use one serialized request queue with at least 0.5 s between requests, and poll `/context` every 60 s.

# Parsing Notes
- Many values arrive as strings, including booleans and numbers.
- Guest buildings must be merged into discovery.
- Accessory UUID generation uses the MELCloud Home unit id to preserve HomeKit identity.

# Warnings
- The old `melcloudhome.com/api/...` browser-session flow is obsolete for this plugin. In April 2026 it returned HTTP 503 for more than two days, and the clients moved to the mobile BFF, with control paths under `/monitor/`.
- OAuth/Cognito HTML parsing is brittle by nature; keep auth parsing isolated and defensive.
- Keep cached accessories during transient API failures so HomeKit identities do not flap.

# Sources
- Home Assistant `andrew-blake/melcloudhome` at `8cfaf783d3ceec5bbcd7f2c622bf025fd6c9a618`: `custom_components/melcloudhome/api/` and `docs/` (ADR-019, ADR-025, ADR-026, `docs/api/*.md`, `docs/research/web-bff-websocket-capture/README.md`).
- `eehnsio/homebridge-melcloud-home` `src/platform.ts`: refresh-token chain revocation measurements.
- `OlivierZal/com.melcloud` `src/api/home.ts`: sign-in throttle with HTTP 429.
- Home Assistant core `melcloud_home` integration (since 2026-06-11, `aiomelcloudhome`).
