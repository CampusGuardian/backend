# Campus Guardian — Phase 5 Integration & Deployment Hardening

## Purpose

Phase 5 adds repeatable quality gates and a deployment preflight. It does **not** claim that the hardware-to-cloud system has passed integration testing. Those tests require the actual MongoDB instance, HiveMQ broker, ESP hardware, mobile app and browser environment.

## Changes in this package

- `.github/workflows/quality-gates.yml`: separate backend and web CI jobs. Backend runs typecheck, Vitest and production TypeScript build. Web runs typecheck and Next.js production build.
- `api/scripts/deployment-preflight.mjs`: validates required deployment variables, production JWT secret quality, MQTT TLS configuration, explicit CORS origins and disabled prototype/demo flags.
- `api/scripts/smoke-test.mjs`: checks liveness, dependency readiness, API contract root, 404/request-ID behavior, and—when test credentials are supplied—login, identity, scoped device list and private notification feed contract.
- `api/package.json`: adds `preflight:deploy` command.

## Local verification commands

Backend:

```bash
cd api
npm install
npm run preflight:deploy
npm run typecheck
npm test
npm run build
npm run smoke
```

Web:

```bash
cd web
npm install
npm run typecheck
npm run build
```

For authenticated smoke checks, set `CG_TEST_EMAIL` and `CG_TEST_PASSWORD` to a dedicated non-production test account. Never put production credentials in CI variables for this smoke test. Set `CG_API_BASE_URL` if the API is not on localhost. Set `CG_EXPECT_NOT_READY=true` only when intentionally testing a dependency outage.

## Required live integration acceptance tests

| Test | Procedure | Expected result |
|---|---|---|
| API startup | Start MongoDB and HiveMQ, then start API | API starts only after MongoDB index initialization; MQTT connects |
| Liveness/readiness | Query `/health/live` and `/ready` | Liveness remains 200; readiness 200 only when MongoDB and MQTT are connected |
| MQTT outage | Stop broker while API remains running | `/ready` becomes 503; API process remains alive |
| MQTT recovery | Restart broker | Client reconnects and resubscribes; `/ready` returns 200 |
| Device telemetry | Send authenticated node telemetry through Master | Exactly one canonical runtime frame for a given device/boot/sequence; UI shows the latest accepted frame |
| Duplicate frame | Replay the same authenticated frame | No duplicate canonical frame or duplicate side effects |
| Incident workflow | Create, assign, transition and close incident | State transitions, audit records and intended notifications agree |
| Notification privacy | Login as two unrelated residents | Each resident sees only notifications addressed to their own user ID |
| Manager scope | Compare managers assigned to different locations | Each manager sees only authorized locations and recipients |
| Session revocation | Logout/revoke session, then reuse access/socket session | HTTP and realtime authorization reject revoked/expired session according to current auth policy |
| Firmware reconnect | Power-cycle slave and separately Master | Node re-pairs/reconnects without changing permanent device ID or credential |
| Mobile/web parity | Perform supported workflows in both clients | Same backend state and authorization; no client-only fake success state |

Record the test date, source commit, device firmware versions, API version, broker version, tester and actual result. A test is not passed because a screen renders or an MQTT publish callback reports success.

## Deployment sequence

1. Back up MongoDB and verify the restore procedure before deploying schema/index changes.
2. Apply production secrets and explicit `CORS_ORIGINS`; do not copy `.env` from a developer machine.
3. Run `npm run preflight:deploy` in the API deployment environment.
4. Deploy API and confirm startup/index initialization succeeds.
5. Confirm `/health/live` and `/ready`; verify MQTT TLS certificate validation and broker ACLs independently.
6. Deploy web and verify login, role/scope boundaries, incidents, maintenance, notifications and session revocation.
7. Run hardware acceptance tests with one node of each supported hardware family before scaling out.
8. Monitor request IDs, audit records, MQTT reconnect logs, notification feed and device health during a supervised pilot.

## Important limitations

- CI installs dependencies from package manifests without lockfile enforcement because the web package currently has no committed lockfile. Pin and commit lockfiles before treating CI as a reproducible release gate.
- The GitHub Actions workflow is added but has not run in this environment.
- No automated browser test suite, hardware-in-the-loop runner, broker integration fixture, backup automation or disaster-recovery drill is added here.
- Deployment preflight validates configuration shape; it cannot prove DNS, TLS certificate validity, MQTT ACL correctness, database reachability, index cleanliness or backup restorability.
- Do not expose MongoDB or the HiveMQ management interface publicly. Restrict broker listener ports and enforce broker ACLs/firewall rules.
