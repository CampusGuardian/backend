import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  EXPO_DEMO_MODE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  PROTOTYPE_LOCATION_INDEPENDENT_RUNTIME: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  PROTOTYPE_ACCEPT_CONFIGURING_RUNTIME: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  API_PREFIX: z.string().default("/api/v1"),
  MONGODB_URI: z
    .string()
    .min(1)
    .default("mongodb://localhost:27017/campus_guardian"),
  JWT_ACCESS_SECRET: z
    .string()
    .min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  JWT_ACCESS_TTL: z.string().default("15m"),
  DEVICE_CREDENTIAL_ENCRYPTION_KEY: z.string().optional().default(""),
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:3000,http://localhost:8081"),
  MQTT_URL: z.string().default("mqtt://127.0.0.1:1883"),
  MQTT_USERNAME: z.string().optional().default(""),
  MQTT_PASSWORD: z.string().optional().default(""),
  MQTT_TLS_CA_FILE: z.string().optional().default(""),
  MQTT_CLIENT_ID: z.string().default("cg-backend"),
  MQTT_TOPIC_ROOT: z.string().regex(/^[A-Za-z0-9_-]+\/v[0-9]+$/).default("cg/v1"),
  EXPO_SITE_ID: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).default("EXPO_SITE"),
  EXPO_BUILDING_ID: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).default("BLOCK_A"),
  EXPO_MASTER_ID: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).default("CG-MASTER-00001"),
  MQTT_PROTOCOL_VERSION: z.coerce
    .number()
    .int()
    .refine(
      (v) => v === 4 || v === 5,
      "MQTT_PROTOCOL_VERSION must be 4 (MQTT 3.1.1) or 5 (MQTT 5)",
    )
    .default(4),
  DEVICE_STALE_AFTER_SECONDS: z.coerce.number().int().min(10).default(30),
  DEVICE_OFFLINE_AFTER_SECONDS: z.coerce.number().int().min(20).default(120),
  DEVICE_HEALTH_REFRESH_SECONDS: z.coerce.number().int().min(5).default(10),
});

const parsedEnv = envSchema.parse(process.env);
if (
  (parsedEnv.PROTOTYPE_LOCATION_INDEPENDENT_RUNTIME ||
    parsedEnv.PROTOTYPE_ACCEPT_CONFIGURING_RUNTIME) &&
  (parsedEnv.NODE_ENV === "production" || !parsedEnv.EXPO_DEMO_MODE)
) {
  throw new Error(
    "Campus Guardian prototype runtime flags require NODE_ENV=development or test and EXPO_DEMO_MODE=true",
  );
}
if (parsedEnv.NODE_ENV === "production" && !parsedEnv.EXPO_DEMO_MODE) {
  if (!parsedEnv.MQTT_URL.startsWith("mqtts://"))
    throw new Error("Production MQTT_URL must use mqtts:// TLS");
  if (!parsedEnv.MQTT_USERNAME || !parsedEnv.MQTT_PASSWORD)
    throw new Error("Production MQTT_USERNAME and MQTT_PASSWORD are required");
  if (!parsedEnv.MQTT_TLS_CA_FILE)
    throw new Error(
      "Production MQTT_TLS_CA_FILE is required for broker certificate verification",
    );
}
if (parsedEnv.EXPO_DEMO_MODE && !parsedEnv.MQTT_URL.startsWith("mqtt://")) {
  throw new Error("EXPO_DEMO_MODE requires a plaintext mqtt:// broker URL");
}
if (
  parsedEnv.DEVICE_OFFLINE_AFTER_SECONDS <= parsedEnv.DEVICE_STALE_AFTER_SECONDS
) {
  throw new Error(
    "DEVICE_OFFLINE_AFTER_SECONDS must be greater than DEVICE_STALE_AFTER_SECONDS",
  );
}
export const env = parsedEnv;
export const corsOrigins = env.CORS_ORIGINS.split(",")
  .map((s) => s.trim())
  .filter(Boolean);
