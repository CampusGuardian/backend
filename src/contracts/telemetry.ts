import { z } from "zod";

const isoDateOrNull = z.string().datetime({ offset: true }).nullable();
const healthState = z.enum(["OK", "DEGRADED", "FAULT", "UNKNOWN"]);
const sensorState = z.enum([
  "OK",
  "DEGRADED",
  "FAULT",
  "DISCONNECTED",
  "UNKNOWN",
]);
const sensorQuality = z.enum([
  "VALID",
  "OUT_OF_RANGE",
  "STALE",
  "MISSING",
  "INVALID",
]);

export const telemetrySchema = z
  .object({
    schemaVersion: z.literal(1),
    messageType: z.literal("telemetry"),
    messageId: z.string().min(8).max(128),
    deviceId: z.string().min(3).max(128),
    masterId: z.string().min(3).max(128),
    bootId: z.string().min(8).max(128),
    sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    protocolVersion: z.string().min(1).max(64),
    firmwareVersion: z.string().min(1).max(64),
    configVersion: z.number().int().nonnegative(),
    uptimeMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    eventTime: isoDateOrNull,
    masterReceivedAt: isoDateOrNull,
    readings: z
      .record(
        z.union([
          z.number().finite(),
          z.boolean(),
          z.string().max(256),
          z.null(),
        ]),
      )
      .refine(
        (v) => Object.keys(v).length > 0 && Object.keys(v).length <= 64,
        "readings must contain 1-64 values",
      ),
    sensorStates: z
      .record(
        z
          .object({
            state: sensorState,
            quality: sensorQuality,
            sampleAgeMs: z.number().int().nonnegative().optional(),
          })
          .strict(),
      )
      .refine(
        (v) => Object.keys(v).length > 0 && Object.keys(v).length <= 32,
        "sensorStates must contain 1-32 sensors",
      ),
  })
  .strict();

export type TelemetryMessage = z.infer<typeof telemetrySchema>;

const connectivityState = z.enum([
  "CONNECTED",
  "DISCONNECTED",
  "DEGRADED",
  "NOT_APPLICABLE",
  "UNKNOWN",
]);
export const healthMessageSchema = z
  .object({
    schemaVersion: z.literal(1),
    messageType: z.literal("health"),
    messageId: z.string().min(8).max(128),
    deviceId: z.string().min(3).max(128),
    masterId: z.string().min(3).max(128),
    bootId: z.string().min(8).max(128),
    sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    uptimeMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    firmwareVersion: z.string().min(1).max(64),
    protocolVersion: z.string().min(1).max(64),
    configVersion: z.number().int().nonnegative(),
    health: z
      .object({
        overall: healthState,
        connectivity: z
          .object({ espNow: connectivityState, mqtt: connectivityState })
          .strict(),
        storage: healthState,
        watchdog: healthState,
        freeHeapBytes: z.number().int().nonnegative().optional(),
        resetReason: z.string().max(64).optional(),
        sensors: z.record(healthState).optional(),
      })
      .strict(),
    masterReceivedAt: isoDateOrNull.optional(),
  })
  .strict();
export type HealthMessage = z.infer<typeof healthMessageSchema>;

const numericRangeSchema = z
  .object({
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
  })
  .strict()
  .refine(
    (v) => v.min === undefined || v.max === undefined || v.min <= v.max,
    "range min must not exceed max",
  );
export const sensorCapabilitySchema = z
  .object({
    sensorId: z.string().min(2).max(64),
    sensorType: z.string().min(2).max(64),
    readingKeys: z.array(z.string().min(1).max(64)).max(16),
    valueTypes: z.record(z.enum(["number", "boolean", "string"])).default({}),
    units: z.record(z.string().max(24)).optional(),
    ranges: z.record(numericRangeSchema).optional(),
    valueEnums: z.record(z.array(z.string().max(64)).min(1).max(32)).optional(),
  })
  .strict()
  .superRefine((sensor, ctx) => {
    for (const key of sensor.readingKeys) {
      if (!sensor.valueTypes[key])
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["valueTypes", key],
          message: "Every reading key requires an explicit value type",
        });
      if (sensor.ranges?.[key] && sensor.valueTypes[key] !== "number")
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["ranges", key],
          message: "Numeric ranges require a number reading",
        });
      if (sensor.valueEnums?.[key] && sensor.valueTypes[key] !== "string")
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["valueEnums", key],
          message: "Value enums require a string reading",
        });
    }
  });
export type SensorCapability = z.infer<typeof sensorCapabilitySchema>;

export function validateReadingsAgainstCapabilities(
  readings: Record<string, unknown>,
  sensorStates: Record<string, unknown>,
  sensors: SensorCapability[],
) {
  const allowed = new Map<
    string,
    {
      min?: number;
      max?: number;
      values?: string[];
      type?: "number" | "boolean" | "string";
    }
  >();
  const allowedSensorIds = new Set<string>();
  for (const sensor of sensors) {
    allowedSensorIds.add(sensor.sensorId);
    for (const key of sensor.readingKeys)
      allowed.set(key, {
        ...(sensor.ranges?.[key] ?? {}),
        values: sensor.valueEnums?.[key],
        type: sensor.valueTypes[key],
      });
  }
  const keys = Object.keys(readings);
  if (keys.some((key) => !allowed.has(key)))
    return { valid: false as const, reason: "UNDECLARED_READING_KEY" };
  if (
    Object.keys(sensorStates).some(
      (sensorId) => !allowedSensorIds.has(sensorId),
    )
  )
    return { valid: false as const, reason: "UNDECLARED_SENSOR_STATE" };
  if (sensors.some((sensor) => !(sensor.sensorId in sensorStates)))
    return { valid: false as const, reason: "MISSING_SENSOR_STATE" };
  for (const key of keys) {
    const value = readings[key];
    const range = allowed.get(key)!;
    if (value !== null && typeof value !== range.type)
      return { valid: false as const, reason: "READING_TYPE_MISMATCH", key };
    if (
      typeof value === "number" &&
      ((range.min !== undefined && value < range.min) ||
        (range.max !== undefined && value > range.max))
    ) {
      return { valid: false as const, reason: "READING_OUT_OF_RANGE", key };
    }
    if (
      typeof value === "string" &&
      range.values &&
      !range.values.includes(value)
    )
      return {
        valid: false as const,
        reason: "READING_VALUE_NOT_ALLOWED",
        key,
      };
  }
  return { valid: true as const };
}

export function hasSensorFault(
  sensorStates: Record<string, { state: string; quality: string }>,
) {
  return Object.values(sensorStates).some(
    (sensor) =>
      ["FAULT", "DISCONNECTED", "DEGRADED"].includes(sensor.state) ||
      sensor.quality === "INVALID",
  );
}
