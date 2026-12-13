# Campus Guardian — Phase 6: End-to-End System Validation

## Purpose

Phase 6 adds a live acceptance runner for the real sensor-to-cloud path. It does not emulate a sensor, forge an authenticated runtime frame, or claim that hardware has passed. The test waits for a new frame produced by the physical node and checks that the authenticated API exposes it exactly once.

## Included

- `api/scripts/e2e-system-check.mjs`: read-only live-system test.
- `npm run e2e:system`: convenience script.
- Existing unit/contract tests and Phase 5 deployment preflight remain in place.

## Required test environment

Run against a dedicated test deployment and test accounts. Do not use production resident credentials or a production device for destructive testing.

Set these variables in the API environment or shell:

```dotenv
CG_API_BASE_URL=http://127.0.0.1:4000
CG_API_PREFIX=/api/v1
CG_TEST_EMAIL=integration-test@example.invalid
CG_TEST_PASSWORD=use-a-dedicated-test-password
CG_TEST_DEVICE_ID=CG-NODE-REPLACE-ME
CG_E2E_TIMEOUT_SECONDS=180
CG_E2E_POLL_MS=3000
```

Optional authorization-isolation test:

```dotenv
CG_TEST_OTHER_EMAIL=out-of-scope-test@example.invalid
CG_TEST_OTHER_PASSWORD=another-dedicated-test-password
```

The second account must genuinely have no scope containing the test device. Otherwise the isolation test is invalid, not a product failure.

## Run sequence

1. Deploy the Phase 5 source and start MongoDB, HiveMQ/MQTT, backend and web console.
2. Confirm the Master is connected to the broker and the sensing node is ACTIVE, assigned to that Master and correctly located.
3. Confirm `/health/live` and `/ready` return HTTP 200.
4. Start the test from `api/`:

   ```bash
   npm run e2e:system
   ```

5. When prompted in the terminal, trigger a new real sensor sample (or wait for the next scheduled sample).
6. Confirm the script observes a new `bootCounter`/`sequence` and exactly one matching record in telemetry history.
7. If configured, confirm a second out-of-scope account receives HTTP 404 for that device.
8. Separately open the web console and verify the same device's latest sample and status. This UI check remains manual in this phase.

## What the automated check proves

- API process is live and dependency readiness is green.
- A test account can authenticate and call `/auth/me`.
- The private notification feed has the expected response shape.
- A newer telemetry frame from the physical node becomes visible through the authenticated API.
- The observed bootCounter/sequence pair appears once in the API history response.
- Optional second-account scope isolation returns 404.

## What it does NOT prove

- That the sensor reading is physically calibrated or correct.
- That every sensor profile and every node hardware target works.
- That a duplicate/replayed MQTT message was injected and rejected in a live broker session. The API history check only verifies the observed stored frame is unique in the returned history window; the database unique indexes and runtime replay policy require their own tests.
- That Socket.IO notifications are received by a real browser under network interruption.
- That Expo push notifications work. Push delivery is not part of this implementation.
- That all incident, maintenance, enrollment, credential rotation or recovery workflows pass end-to-end.

## Manual hardware-to-cloud acceptance matrix

| Layer | Evidence to collect | Pass condition |
|---|---|---|
| Sensor | Serial log/raw reading | Sensor sample changes when physically stimulated; invalid samples remain explicitly invalid |
| Slave firmware | Device ID, boot counter, sequence | Stable permanent ID; sequence advances; no silent identity change |
| ESP-NOW | Master receive log | Correct assigned node accepted; unrelated node rejected |
| Master | Runtime event log | Correct `deviceId`, `masterId`, key version and frame metadata |
| MQTT | Broker ACL/log | Master publishes only to its assigned runtime topic; unauthorized topic denied |
| Backend auth | Runtime ingestion logs | HMAC accepted; wrong key, wrong Master, stale sequence and replay rejected |
| MongoDB | `DeviceRuntimeFrame` | One canonical record per device + boot counter + sequence |
| REST API | Latest telemetry/history | New frame visible to authorized user; out-of-scope user sees 404 |
| Socket.IO | Browser network/logs | Authenticated user receives only permitted location/device events; reconnect restores subscriptions |
| Web console | Device detail/dashboard | Same sequence and raw values appear; no fabricated units or stale status shown as live |
| Expo app | Device detail/dashboard | Same sequence and raw values appear; refresh/reconnect recovers without duplicate display |

## Failure triage

- No frame arrives: inspect sensor validity, slave serial logs, ESP-NOW pairing/channel, Master relay, MQTT connection/topic ACL, and backend HMAC/replay rejection reason.
- Frame accepted but REST is stale: inspect `DeviceRuntimeFrame` insertion, device `latestTelemetry` update and route response.
- REST works but web is stale: inspect browser API base URL, authentication token, polling and Socket.IO subscriptions.
- Only one account sees a device incorrectly: inspect user scope and `deviceScopeFilter`; do not loosen authorization to make the screen populate.
- Readiness is 503: inspect both MongoDB connectivity and MQTT connection; `/ready` is a dependency check, not just a process check.

## Safety

This runner performs read-only API checks and authentication. It does not create, delete, approve, retire, reset or re-key devices/accounts. Use dedicated integration credentials and rotate them if exposed.

## Phase 6 source hygiene finding

The Phase 5 API TypeScript project included two unreferenced legacy route modules under `src/services/` (`enrollmentRoutes.ts` and `registryRoutes.ts`). The active app mounts the corresponding maintained modules under `src/routes/`; the legacy files imported service exports that no longer exist. They were excluded from the TypeScript project build, but retained in the source archive for traceability. Do not re-import these legacy modules; make changes in `src/routes/` instead.
