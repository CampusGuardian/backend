import "dotenv/config";

const base = (process.env.CG_API_BASE_URL ?? "http://127.0.0.1:4000").replace(
  /\/$/,
  "",
);
const prefix = process.env.CG_API_PREFIX ?? "/api/v1";
const checks = [];
async function check(name, path, options = {}, expected = 200) {
  try {
    const response = await fetch(`${base}${path}`, {
      ...options,
      headers: { ...(options.headers ?? {}) },
    });
    const ok = response.status === expected;
    checks.push({ name, ok, status: response.status, expected });
    return response;
  } catch (error) {
    checks.push({ name, ok: false, error: String(error) });
    return null;
  }
}
await check("liveness", "/health");
await check("readiness", "/ready");
let token;
if (process.env.CG_TEST_EMAIL && process.env.CG_TEST_PASSWORD) {
  const response = await check("login", `${prefix}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-client-type": "mobile" },
    body: JSON.stringify({
      email: process.env.CG_TEST_EMAIL,
      password: process.env.CG_TEST_PASSWORD,
    }),
  });
  if (response?.ok) {
    const body = await response.json();
    token = body?.data?.accessToken;
    if (!token)
      checks.push({
        name: "login response access token",
        ok: false,
        error: "data.accessToken missing",
      });
  }
  if (token) {
    await check("authenticated identity", `${prefix}/auth/me`, {
      headers: { authorization: `Bearer ${token}` },
    });
    await check("scoped device list", `${prefix}/devices`, {
      headers: { authorization: `Bearer ${token}` },
    });
  }
} else {
  console.log(
    "Auth smoke tests skipped: set CG_TEST_EMAIL and CG_TEST_PASSWORD to enable.",
  );
}
for (const item of checks)
  console.log(
    `${item.ok ? "PASS" : "FAIL"} ${item.name}${item.status ? ` (HTTP ${item.status}, expected ${item.expected})` : item.error ? `: ${item.error}` : ""}`,
  );
const failed = checks.filter((x) => !x.ok).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed.`);
if (failed) process.exit(1);
