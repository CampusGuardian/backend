import "dotenv/config";

const base = (process.env.CG_API_BASE_URL ?? "http://127.0.0.1:4000").replace(/\/$/, "");
const prefix = process.env.CG_API_PREFIX ?? "/api/v1";
const timeoutMs = Math.max(30, Number(process.env.CG_E2E_TIMEOUT_SECONDS ?? 180)) * 1000;
const pollMs = Math.max(1000, Number(process.env.CG_E2E_POLL_MS ?? 3000));
const results = [];

function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function request(path, options = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { ...(options.headers ?? {}) },
    signal: AbortSignal.timeout(15000),
  });
  return response;
}

async function login(email, password) {
  const response = await request(`${prefix}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-client-type": "mobile" },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) throw new Error(`login failed: HTTP ${response.status}`);
  const body = await response.json();
  const token = body?.data?.accessToken;
  if (typeof token !== "string" || !token) throw new Error("login response did not contain data.accessToken");
  return token;
}

async function readLatest(token, deviceId) {
  const response = await request(`${prefix}/devices/${encodeURIComponent(deviceId)}/telemetry/latest`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`device telemetry read failed: HTTP ${response.status}`);
  const body = await response.json();
  return body?.data?.latestTelemetry ?? null;
}

async function main() {
  const live = await request("/health/live");
  record("API liveness", live.ok, `HTTP ${live.status}`);
  if (!live.ok) throw new Error("API liveness failed");

  const ready = await request("/ready");
  record("API dependency readiness", ready.ok, `HTTP ${ready.status}`);
  if (!ready.ok) throw new Error("API is not ready; check MongoDB and MQTT before continuing");

  const email = process.env.CG_TEST_EMAIL;
  const password = process.env.CG_TEST_PASSWORD;
  const deviceId = process.env.CG_TEST_DEVICE_ID;
  if (!email || !password || !deviceId) {
    throw new Error("Set CG_TEST_EMAIL, CG_TEST_PASSWORD and CG_TEST_DEVICE_ID for the end-to-end hardware-to-cloud check");
  }

  const token = await login(email, password);
  record("Test account authentication", true);

  const me = await request(`${prefix}/auth/me`, { headers: { authorization: `Bearer ${token}` } });
  record("Authenticated identity endpoint", me.ok, `HTTP ${me.status}`);
  if (!me.ok) throw new Error("Authenticated identity check failed");

  const notifications = await request(`${prefix}/notifications`, { headers: { authorization: `Bearer ${token}` } });
  if (!notifications.ok) throw new Error(`notification feed failed: HTTP ${notifications.status}`);
  const notificationBody = await notifications.json();
  const notificationContractOk = Array.isArray(notificationBody?.data) && Number.isInteger(notificationBody?.unreadCount);
  record("Private notification feed contract", notificationContractOk);
  if (!notificationContractOk) throw new Error("Notification feed response shape is invalid");

  const baseline = await readLatest(token, deviceId);
  const baselineSequence = Number.isInteger(baseline?.sequence) ? baseline.sequence : -1;
  const baselineBoot = Number.isInteger(baseline?.bootCounter) ? baseline.bootCounter : -1;
  console.log(`\nWaiting for a NEW telemetry frame from ${deviceId}. Trigger a real sensor sample now.`);
  console.log(`Baseline bootCounter=${baselineBoot}, sequence=${baselineSequence}; timeout=${Math.round(timeoutMs / 1000)}s.`);

  const deadline = Date.now() + timeoutMs;
  let observed = null;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, pollMs));
    const current = await readLatest(token, deviceId);
    const sequence = Number.isInteger(current?.sequence) ? current.sequence : -1;
    const boot = Number.isInteger(current?.bootCounter) ? current.bootCounter : -1;
    if (current && (boot > baselineBoot || (boot === baselineBoot && sequence > baselineSequence))) {
      observed = current;
      break;
    }
  }
  const fresh = Boolean(observed);
  record("Fresh hardware telemetry reached authenticated API", fresh,
    fresh ? `bootCounter=${observed.bootCounter}, sequence=${observed.sequence}` : `no newer frame within ${Math.round(timeoutMs / 1000)}s`);
  if (!fresh) throw new Error("No fresh telemetry frame arrived. Check sensor firmware, ESP-NOW, Master, MQTT topic/ACL, runtime HMAC, device status and backend logs.");

  const historyResponse = await request(`${prefix}/devices/${encodeURIComponent(deviceId)}/telemetry?limit=100`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!historyResponse.ok) throw new Error(`telemetry history failed: HTTP ${historyResponse.status}`);
  const historyBody = await historyResponse.json();
  const history = Array.isArray(historyBody?.data) ? historyBody.data : [];
  const matching = history.filter(item => item.bootCounter === observed.bootCounter && item.sequence === observed.sequence);
  const uniqueFrame = matching.length === 1;
  record("Observed frame appears exactly once in API history", uniqueFrame, `matching records=${matching.length}`);
  if (!uniqueFrame) throw new Error("Expected exactly one stored record for the observed bootCounter/sequence pair");

  const otherEmail = process.env.CG_TEST_OTHER_EMAIL;
  const otherPassword = process.env.CG_TEST_OTHER_PASSWORD;
  if (otherEmail && otherPassword) {
    const otherToken = await login(otherEmail, otherPassword);
    const denied = await request(`${prefix}/devices/${encodeURIComponent(deviceId)}/telemetry/latest`, {
      headers: { authorization: `Bearer ${otherToken}` },
    });
    const isolated = denied.status === 404;
    record("Out-of-scope device hidden from second account", isolated, `HTTP ${denied.status}, expected 404`);
    if (!isolated) throw new Error("Scope isolation check failed; confirm the second account is genuinely outside the test device scope");
  } else {
    console.log("SKIP Out-of-scope account isolation — set CG_TEST_OTHER_EMAIL and CG_TEST_OTHER_PASSWORD for a second, deliberately out-of-scope test account.");
  }

  const failed = results.filter(item => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
  if (failed.length) process.exitCode = 1;
}

main().catch(error => {
  console.error(`\nE2E CHECK FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
