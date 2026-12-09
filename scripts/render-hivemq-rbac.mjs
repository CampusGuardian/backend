#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}
const args = process.argv.slice(2);
const valueAfter = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const manifestPath = valueAfter("--manifest");
const hashesPath = valueAfter("--hashes");
const outputPath = valueAfter("--output") ?? "hivemq/generated/credentials.xml";
if (!manifestPath || !hashesPath)
  fail(
    "Usage: node scripts/render-hivemq-rbac.mjs --manifest rbac-manifest.json --hashes rbac-password-hashes.json [--output hivemq/generated/credentials.xml]",
  );

let manifest, hashes;
try {
  manifest = JSON.parse(readFileSync(resolve(manifestPath), "utf8"));
} catch {
  fail("Cannot read/parse manifest JSON");
}
try {
  hashes = JSON.parse(readFileSync(resolve(hashesPath), "utf8"));
} catch {
  fail("Cannot read/parse password hashes JSON");
}
if (
  manifest?.schemaVersion !== 1 ||
  !Array.isArray(manifest.masters) ||
  !manifest.backendPermissions
)
  fail("Unsupported or malformed RBAC manifest");
if (
  !hashes ||
  typeof hashes.backend !== "string" ||
  !hashes.backend.trim() ||
  hashes.backend.includes("REPLACE_")
)
  fail("Missing hashed backend password");
const hashMap = hashes.masters ?? {};
const xml = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
const safeId = (s) => /^[A-Za-z0-9_-]{1,128}$/.test(s);
const permissionXml = (items, activity, allowWildcards = false) =>
  items
    .map((topic) => {
      if (
        typeof topic !== "string" ||
        !topic ||
        topic.includes("#") ||
        (!allowWildcards && topic.includes("+"))
      )
        fail(`Invalid ${activity} topic in manifest`);
      return `        <permission><topic>${xml(topic)}</topic><activity>${activity}</activity></permission>`;
    })
    .join("\n");
const users = [
  `    <user><name>cg-backend</name><password>${xml(hashes.backend)}</password><roles><id>cg-backend-role</id></roles></user>`,
];
const roles = [
  `    <role><id>cg-backend-role</id><permissions>\n${permissionXml(manifest.backendPermissions.subscribe, "SUBSCRIBE", true)}\n${permissionXml(manifest.backendPermissions.publish, "PUBLISH", true)}\n    </permissions></role>`,
];
const seen = new Set();
for (const master of manifest.masters) {
  if (!safeId(master.username) || !safeId(master.masterId))
    fail("Unsafe Master identity in manifest");
  if (seen.has(master.username))
    fail(`Duplicate Master username: ${master.username}`);
  seen.add(master.username);
  const hash = hashMap[master.username];
  if (typeof hash !== "string" || !hash.trim() || hash.includes("REPLACE_"))
    fail(`Missing extension-generated password hash for ${master.username}`);
  const roleId = `role-${master.username}`;
  users.push(
    `    <user><name>${xml(master.username)}</name><password>${xml(hash)}</password><roles><id>${xml(roleId)}</id></roles></user>`,
  );
  roles.push(
    `    <role><id>${xml(roleId)}</id><permissions>\n${permissionXml(master.permissions.publish, "PUBLISH")}\n${permissionXml(master.permissions.subscribe, "SUBSCRIBE")}\n    </permissions></role>`,
  );
}
const output = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<file-rbac>\n  <users>\n${users.join("\n")}\n  </users>\n  <roles>\n${roles.join("\n")}\n  </roles>\n</file-rbac>\n`;
mkdirSync(dirname(resolve(outputPath)), { recursive: true });
writeFileSync(resolve(outputPath), output, { mode: 0o600 });
console.log(
  `Wrote ${outputPath} with ${manifest.masters.length} Master identities. No plaintext passwords were read or written.`,
);
