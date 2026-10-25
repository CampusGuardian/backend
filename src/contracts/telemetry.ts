import { z } from "zod";

const isoDateOrNull = z.string().datetime({ offset: true }).nullable();

export const telemetrySchema = z
  .object({
    schemaVersion: z.literal(1),
    messageId: z.string().min(8).max(128),
    deviceId: z.string().min(3).max(128),
    masterId: z.string().min(3).max(128),
    nodeType: z.enum(["ROOM", "WATER", "LAUNDRY"]),
    siteId: z.string().min(1).max(128),
    buildingId: z.string().min(1).max(128),
    floorId: z.string().min(1).max(128),
    locationId: z.string().min(1).max(128),
    firmwareVersion: z.string().min(1).max(64),
    protocolVersion: z.string().max(64).optional(),
    sequence: z.number().int().nonnegative(),
    bootId: z.string().max(128).optional(),
    uptimeMs: z.number().int().nonnegative(),
    eventTime: isoDateOrNull,
    masterReceivedAt: isoDateOrNull,
    readings: z.record(
      z.union([
        z.number().finite(),
        z.boolean(),
        z.string().max(256),
        z.null(),
      ]),
    ),
    quality: z
      .enum(["VALID", "OUT_OF_RANGE", "SENSOR_FAULT", "STALE", "UNAVAILABLE"])
      .optional(),
    simulated: z.boolean().optional(),
  })
  .strict();

export type TelemetryMessage = z.infer<typeof telemetrySchema>;
