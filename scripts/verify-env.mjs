import fs from "node:fs";
import "dotenv/config";

const required = ["MONGODB_URI", "JWT_ACCESS_SECRET", "MQTT_URL"];
const errors = [];
for (const key of required) {
  const value = process.env[key];
  if (!value || value.trim() === "") errors.push(`${key} is required`);
}
if ((process.env.JWT_ACCESS_SECRET ?? "").length < 32)
  errors.push("JWT_ACCESS_SECRET must contain at least 32 characters");
if (process.env.NODE_ENV === "production") {
  if ((process.env.JWT_ACCESS_SECRET ?? "").includes("replace-with-"))
    errors.push("JWT_ACCESS_SECRET still contains the example placeholder");
  if (
    !process.env.CORS_ORIGINS ||
    process.env.CORS_ORIGINS.includes("localhost")
  )
    errors.push("CORS_ORIGINS must be explicitly set to production origins");
  if (
    (process.env.MQTT_URL ?? "").startsWith("mqtt://") &&
    !["127.0.0.1", "localhost", "hivemq"].some((h) =>
      process.env.MQTT_URL.includes(h),
    )
  ) {
    console.warn(
      "WARNING: MQTT uses plaintext mqtt:// to a non-local host; do not use over an untrusted network.",
    );
  }
}
if (errors.length) {
  console.error("Environment validation failed:\n- " + errors.join("\n- "));
  process.exit(1);
}
console.log(
  "Environment variable presence/basic checks passed. This does not validate external services or security configuration.",
);
