import "dotenv/config";

const errors = [];
const warnings = [];
const required = ["MONGODB_URI", "JWT_ACCESS_SECRET", "MQTT_URL", "CORS_ORIGINS"];
for (const name of required) {
  if (!process.env[name]?.trim()) errors.push(`${name} is required`);
}
const secret = process.env.JWT_ACCESS_SECRET ?? "";
if (secret.length < 32) errors.push("JWT_ACCESS_SECRET must be at least 32 characters");
if (/replace-with|change-me|example-secret|development-secret/i.test(secret)) {
  errors.push("JWT_ACCESS_SECRET appears to be a placeholder");
}
const production = process.env.NODE_ENV === "production";
const mqttUrl = process.env.MQTT_URL ?? "";
if (production) {
  if (!mqttUrl.startsWith("mqtts://")) errors.push("Production MQTT_URL must use mqtts://");
  if (!process.env.MQTT_USERNAME || !process.env.MQTT_PASSWORD) errors.push("Production MQTT credentials are required");
  if (!process.env.MQTT_TLS_CA_FILE) errors.push("Production MQTT_TLS_CA_FILE is required");
  const origins = (process.env.CORS_ORIGINS ?? "").split(",").map(x => x.trim()).filter(Boolean);
  if (!origins.length || origins.some(x => /localhost|127\.0\.0\.1/i.test(x))) {
    errors.push("Production CORS_ORIGINS must contain only explicitly configured non-local origins");
  }
  if (process.env.EXPO_DEMO_MODE === "true") errors.push("EXPO_DEMO_MODE must be disabled in production");
  if (process.env.PROTOTYPE_LOCATION_INDEPENDENT_RUNTIME === "true" || process.env.PROTOTYPE_ACCEPT_CONFIGURING_RUNTIME === "true") {
    errors.push("Prototype runtime flags must be disabled in production");
  }
} else {
  warnings.push("Non-production mode: production TLS/CORS rules are not being enforced.");
}
if (process.env.MQTT_TLS_CA_FILE && !/^(\/|[A-Za-z]:\\)/.test(process.env.MQTT_TLS_CA_FILE)) {
  warnings.push("MQTT_TLS_CA_FILE should be an absolute path inside the deployed runtime/container.");
}
for (const warning of warnings) console.warn(`WARNING: ${warning}`);
if (errors.length) {
  console.error("Deployment preflight failed:\n- " + errors.join("\n- "));
  process.exit(1);
}
console.log("Deployment preflight passed. External connectivity, certificate validity, database indexes and broker ACLs still require live checks.");
