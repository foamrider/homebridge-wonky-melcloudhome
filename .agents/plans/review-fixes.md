# Plan: fix the 2026-11-22 review findings

Status: approved by the user on 2026-11-22 ("tackle all the issues, blockers, should fixes and
all suggestions"). Delete this file when the work is merged into the lead branch and the docs in
`.agents/docs/` are updated.

## Decisions

- Node `^22.12.0 || ^24 || ^26`, Homebridge `^1.8.0 || ^2.0.0`. CI tests Homebridge 1.11 and 2.5.
- ESLint 10 flat config with type-aware typescript-eslint rules. Tests use `node:test`.
- Fan tile power is the AC power (as Home Assistant's ADR-025).
- WebSocket push with the built-in `WebSocket`; frames only trigger a debounced refresh.
- A unit missing from the cloud stays as a "No Response" accessory for 7 days, then is removed.
- No token persistence.

## Parts

| Part | Scope | Owner |
|---|---|---|
| 0 | Tooling, CI, shared contracts in `src/types.ts`, test harness in `src/testing/` | lead |
| A | Client: write merging, single-flight auth, timeouts, error classes, cookies, context validation | subagent |
| B | Accessories: HomeKit ranges and steps, ATW modes and status, fan, local state, reachability | subagent |
| C | Platform: startup retry, scheduler, backoff, reachability, missing units, config | subagent |
| D | WebSocket push listener | subagent |
| E | Integration, README, `.agents/docs/`, review | lead |

## Acceptance

- Every blocker, should-fix, and suggestion from the review is fixed or has a stated reason.
- Each changed behavior has a test that fails without the change.
- `npm run check` and `npm run build` pass on Homebridge 1.11 and 2.5.
