# melcloudhome-homebridge

## Overview

Homebridge platform plugin for Mitsubishi Electric MELCloud Home devices. This repository follows the agent rules and plan lifecycle described below.

- Target MELCloud Home (`melcloudhome.com`, API at `mobile.bff.melcloudhome.com`). Do not use the legacy MELCloud API (`app.melcloud.com`).

## Project Rules

- Keep code readable and self-documenting.
- Use minimal comments; only for non-obvious logic.
- Use English for code comments and documentation.
- Ask before running tests or linters.

## Validation

- `npm run typecheck`: `tsc -p tsconfig.json --noEmit` over source and tests.
- `npm run lint`: ESLint with type-aware typescript-eslint rules (`eslint.config.mjs`).
- `npm test`: cleans `build/`, compiles with `tsconfig.json`, and runs `node --test "build/**/*.test.js"`.
- `npm run build`: emits the shipped code to `dist/` with `tsconfig.build.json`.
- `npm run check`: typecheck, lint, and tests. Run it and `npm run build` before you call a change ready.
- One test file: `npx tsc -p tsconfig.json && node --test build/<path>.test.js`.
- CI (`.github/workflows/ci.yml`) runs the same checks on Node 22, 24, and 26 with Homebridge 2.5, 1.11, and 1.8 (the lowest supported). To check an older Homebridge locally, run `npm install --no-save homebridge@~1.8.0` (or `~1.11.0`), run the checks, then `npm ci`.
- Check that every Homebridge API you call exists in Homebridge 1.8; for example, `PlatformAccessory.updateDisplayName` arrived in 1.9.

## Tests

- Put tests next to the code as `src/**/*.test.ts`, using `node:test` and `node:assert/strict`.
- Use the harness in `src/testing/`: `createTestHomebridge()` gives the real Homebridge API and HAP, `createTestLog()` records log lines, and `writeCharacteristic`, `readCharacteristic`, and `hapStatusOf` drive HomeKit handlers.
- Use `FakeMelCloud` and `createTestClient()` (`src/testing/fake-melcloud.ts`) for an in-memory MELCloud Home with the login flow, single-use refresh tokens, `/context`, and control writes. `src/testing/units.ts` builds units, capabilities, and an accessory harness.
- Extend `src/end-to-end.test.ts` for behavior that crosses the client, platform, and accessories.
- Never call the real MELCloud Home API from tests. Use fakes and `node:test` mock timers instead of sleeping.

## Dependencies and Compatibility

- Use npm and `package-lock.json`. The plugin has no runtime dependencies; ask before adding one.
- Support Node `^22.12.0 || ^24 || ^26` and Homebridge `^1.8.0 || ^2.0.0` (`package.json` `engines`). Use only Homebridge and HAP APIs that exist in both majors, such as `onGet`, `onSet`, `setProps`, `updateCharacteristic`, and `HapStatusError`.
- Type loggers as `Logging` from `homebridge`.

## Structure

- `src/client/`: MELCloud Home login, API client, and context parsing (`context.ts`).
- `src/accessories/`: HomeKit services per unit type (`ata.ts`, `atw.ts`).
- `src/platform.ts`: Homebridge lifecycle, accessory registration, and polling.
- `src/types.ts`: shared unit model and the contracts between client, accessories, and platform.

## MELCloud Home API Rules

- Read `.agents/docs/melcloudhome-reference-notes.md` before you change API calls.
- Send the fields that one HomeKit write sets as one request: the device can ignore a second command that arrives about 0.5 s after the first.
- Send the current mode with an air-to-air power-on: a power-on without a mode can fault multi-split outdoor units.
- Never send values outside the documented ranges and steps: the cloud answers 200 and drops invalid writes.
- Serialize token refresh and login: refresh tokens are single-use.
- Never log passwords, tokens, cookies, or the `code`, `state`, and `hash` values.

## Agent Documentation

- `.agents/docs/` contains extended docs (architecture notes, API details).
- `.agents/plans/` contains active plans not yet implemented.
- `.agents/skills/`, when present, contains reusable procedures.

## Plan Lifecycle

1. Create a plan in `.agents/plans/`.
2. Get explicit user approval before implementing the plan.
3. After implementation, update relevant docs in `.agents/docs/`.
4. Delete the completed plan file.
