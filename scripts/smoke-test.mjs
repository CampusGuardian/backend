import "dotenv/config";

const base = (process.env.CG_API_BASE_URL ?? "http://127.0.0.1:4000").replace(/\/$/, "");
const prefix = process.env.CG_API_PREFIX ?? "/api/v1";
const checks = [];
async function check(name, path, options = {}, expected = 200) {
  try {
    const response = await fetch(`${base}${path}`, { ...options, headers: { ...(options.headers ?? {}) } });
    const ok = response.status === expected;
    checks.push({ name, ok, status: response.status, expected, requestId: response.headers.get("x-request-id") });
    return response;
  } catch (error) {
    checks.push({ name, ok: false, error: String(error) });
    return null;
  }
}

await check("liveness", "/health/live");
const readinessExpected = process.env.CG_EXPECT_NOT_READY === "true" ? 503 : 200;
await check("dependency readiness", "/ready", {}, readinessExpected);
const api = await check("API contract root", prefix);
if (api?.ok) {
  const body = await api.json();
  checks.push({ name: "API version contract", ok: body?.apiVersion === "v1" && Boolean(body?.contractVersion) });
}
const unknown = await check("not-found contract", "/__cg_smoke_unknown_route__", {}, 404);
if (unknown) {
  checks.push({ name: "request correlation header", ok: Boolean(unknown.headers.get("x-request-id")) });
}

let token;
if (process.env.CG_TEST_EMAIL && process.env.CG_TEST_PASSWORD) {
  const response = await check("login", `${prefix}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-client-type": "mobile" },
    body: JSON.stringify({ email: process.env.CG_TEST_EMAIL, password: process.env.CG_TEST_PASSWORD }),
  });
  if (response?.ok) {
    const body = await response.json();
    token = body?.data?.accessToken;
    checks.push({ name: "login response access token", ok: Boolean(token) });
  }
  if (token) {
    const auth = { authorization: `Bearer ${token}` };
    await check("authenticated identity", `${prefix}/auth/me`, { headers: auth });
    await check("scoped device list", `${prefix}/devices`, { headers: auth });
    const notifications = await check("private notification feed", `${prefix}/notifications`, { headers: auth });
    if (notifications?.ok) {
      const body = await notifications.json();
      checks.push({ name: "notification feed contract", ok: Array.isArray(body?.data) && Number.isInteger(body?.unreadCount) });
    }
  }
} else {
  console.log("Auth smoke tests skipped: set CG_TEST_EMAIL and CG_TEST_PASSWORD to enable.");
}

for (const item of checks) {
  const detail = item.status ? ` (HTTP ${item.status}, expected ${item.expected})` : item.error ? `: ${item.error}` : "";
  console.log(`${item.ok ? "PASS" : "FAIL"} ${item.name}${detail}`);
}
const failed = checks.filter(x => !x.ok).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed.`);
if (failed) process.exit(1);
