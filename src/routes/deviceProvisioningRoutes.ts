import { Router } from "express";
import { z } from "zod";
import { authenticate, requireRoles, requireGlobalAdmin } from "../middleware/authenticate";
import { sensorCapabilitySchema } from "../contracts/telemetry";
import { provisionDevice } from "../services/deviceProvisioningService";
import { env } from "../config/env";
import { AppError } from "../lib/errors";

export const deviceProvisioningRoutes = Router();
deviceProvisioningRoutes.use(authenticate, requireRoles("ADMIN"), requireGlobalAdmin);

const sensorListSchema = z.array(sensorCapabilitySchema).max(24).superRefine((sensors, ctx) => {
  const sensorIds = new Set<string>();
  const readingKeys = new Set<string>();
  sensors.forEach((sensor, index) => {
    if (sensorIds.has(sensor.sensorId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "sensorId"], message: "sensorId must be unique within a device" });
    }
    sensorIds.add(sensor.sensorId);
    sensor.readingKeys.forEach(key => {
      if (readingKeys.has(key)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "readingKeys"], message: `reading key ${key} is assigned to more than one sensor` });
      }
      readingKeys.add(key);
    });
  });
});

const provisionInput = z.object({
  hardwareFamily: z.enum(["ESP8266", "ESP32", "ESP32_C3"]),
  hardwareModel: z.string().trim().max(100).optional(),
  deviceRole: z.enum(["MASTER", "SENSING_NODE"]),
  nodeType: z.enum(["ROOM", "WATER", "ENVIRONMENT", "LAUNDRY", "GENERIC"]),
  firmwareVersion: z.string().max(40).nullable().optional(),
  protocolVersion: z.string().max(20).nullable().optional(),
  schemaVersion: z.number().int().min(1).default(1),
  sensors: sensorListSchema.default([]),
  capabilities: z.array(z.string().min(1).max(64)).max(32).default([])
}).strict();

deviceProvisioningRoutes.post("/devices/provision", async (req, res) => {
  if (env.NODE_ENV === "production" && !req.secure) {
    throw new AppError(403, "HTTPS_REQUIRED", "Device provisioning is available only over HTTPS");
  }
  const input = provisionInput.parse(req.body);
  const result = await provisionDevice(input, req.auth!.userId, req.header("x-request-id") ?? undefined);

  // This is a one-time provisioning response for a trusted USB/serial utility,
  // not a normal device API response. Prevent intermediary/browser caching.
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.status(201).json({
    data: {
      deviceId: result.deviceId,
      claimPayload: result.claimPayload,
      provisioningBundle: result.provisioningBundle
    }
  });
});
