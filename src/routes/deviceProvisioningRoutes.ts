import { Router } from "express";
import { z } from "zod";
import {
  authenticate,
  requireRoles,
  requireGlobalAdmin,
} from "../middleware/authenticate";
import { sensorCapabilitySchema } from "../contracts/telemetry";
import {
  provisionDevice,
  provisionDeviceWithExistingId,
} from "../services/deviceProvisioningService";
import { env } from "../config/env";
import { AppError } from "../lib/errors";
import {
  cancelPendingCredentialRotation,
  issueRecoveryProvisioning,
  revokeDeviceCredential,
  rotateDeviceCredential,
} from "../services/deviceCredentialLifecycleService";
import { adoptDiscoveredDevice } from "../services/discoveredDeviceAdoptionService";

export const deviceProvisioningRoutes = Router();
deviceProvisioningRoutes.use(
  authenticate,
  requireRoles("ADMIN"),
  requireGlobalAdmin,
);

const sensorListSchema = z
  .array(sensorCapabilitySchema)
  .max(24)
  .superRefine((sensors, ctx) => {
    const sensorIds = new Set<string>();
    const readingKeys = new Set<string>();
    sensors.forEach((sensor, index) => {
      if (sensorIds.has(sensor.sensorId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "sensorId"],
          message: "sensorId must be unique within a device",
        });
      }
      sensorIds.add(sensor.sensorId);
      sensor.readingKeys.forEach((key) => {
        if (readingKeys.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index, "readingKeys"],
            message: `reading key ${key} is assigned to more than one sensor`,
          });
        }
        readingKeys.add(key);
      });
    });
  });

const provisionInput = z
  .object({
    hardwareFamily: z.enum(["ESP8266", "ESP32", "ESP32_C3"]),
    hardwareModel: z.string().trim().max(100).optional(),
    deviceRole: z.enum(["MASTER", "SENSING_NODE"]),
    nodeType: z.enum(["ROOM", "WATER", "LAUNDRY"]),
    firmwareVersion: z.string().max(40).nullable().optional(),
    protocolVersion: z.string().max(20).nullable().optional(),
    schemaVersion: z.number().int().min(1).default(1),
    sensors: sensorListSchema.default([]),
    capabilities: z.array(z.string().min(1).max(64)).max(32).default([]),
  })
  .strict();

deviceProvisioningRoutes.post("/devices/provision", async (req, res) => {
  if (env.NODE_ENV === "production" && !req.secure) {
    throw new AppError(
      403,
      "HTTPS_REQUIRED",
      "Device provisioning is available only over HTTPS",
    );
  }
  const input = provisionInput.parse(req.body);
  const result = await provisionDevice(
    input,
    req.auth!.userId,
    req.header("x-request-id") ?? undefined,
  );

  // This is a one-time provisioning response for a trusted USB/serial utility,
  // not a normal device API response. Prevent intermediary/browser caching.
  res.setHeader(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, private",
  );
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.status(201).json({
    data: {
      deviceId: result.deviceId,
      claimPayload: result.claimPayload,
      provisioningBundle: result.provisioningBundle,
    },
  });
});

const existingProvisionInput = z
  .object({
    deviceId: z.string().regex(/^CG-PEND-[A-Z0-9]{8,32}$/),
    hardwareModel: z.string().trim().max(100).optional(),
    nodeType: z.enum(["ROOM", "WATER", "LAUNDRY"]),
    firmwareVersion: z.string().max(40).nullable().optional(),
    protocolVersion: z.string().max(20).nullable().optional(),
    schemaVersion: z.number().int().min(1).default(1),
    sensors: sensorListSchema.default([]),
    capabilities: z.array(z.string().min(1).max(64)).max(32).default([]),
  })
  .strict();

deviceProvisioningRoutes.post(
  "/devices/provision-existing",
  async (req, res) => {
    requireHttpsInProduction(req);

    const input = existingProvisionInput.parse(req.body);
    const { deviceId, ...deviceInput } = input;

    const result = await provisionDeviceWithExistingId(
      {
        ...deviceInput,
        hardwareFamily: "ESP8266",
        deviceRole: "SENSING_NODE",
      },
      deviceId,
      req.auth!.userId,
      req.header("x-request-id") ?? undefined,
    );

    noStore(res);

    res.status(201).json({
      data: {
        deviceId: result.deviceId,
        claimPayload: result.claimPayload,
        provisioningBundle: result.provisioningBundle,
      },
    });
  },
);

const lifecycleInput = z
  .object({ reason: z.string().trim().min(8).max(500) })
  .strict();
function requireHttpsInProduction(req: import("express").Request) {
  if (env.NODE_ENV === "production" && !req.secure)
    throw new AppError(
      403,
      "HTTPS_REQUIRED",
      "Device credential lifecycle operations require HTTPS",
    );
}
function noStore(res: import("express").Response) {
  res.setHeader(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, private",
  );
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
}

deviceProvisioningRoutes.post("/devices/:deviceId/revoke", async (req, res) => {
  requireHttpsInProduction(req);
  const deviceId = z
    .string()
    .min(3)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/)
    .parse(req.params.deviceId);
  const { reason } = lifecycleInput.parse(req.body);
  const result = await revokeDeviceCredential(
    deviceId,
    req.auth!.userId,
    reason,
    req.header("x-request-id") ?? undefined,
  );
  res.json({ data: result });
});

deviceProvisioningRoutes.post(
  "/devices/:deviceId/rotate-credential",
  async (req, res) => {
    requireHttpsInProduction(req);
    const deviceId = z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/)
      .parse(req.params.deviceId);
    const { reason } = lifecycleInput.parse(req.body);
    const result = await rotateDeviceCredential(
      deviceId,
      req.auth!.userId,
      reason,
      req.header("x-request-id") ?? undefined,
    );
    noStore(res);
    res.json({ data: result });
  },
);

deviceProvisioningRoutes.post(
  "/devices/:deviceId/recover-rotation",
  async (req, res) => {
    requireHttpsInProduction(req);
    const deviceId = z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/)
      .parse(req.params.deviceId);
    const { reason } = lifecycleInput.parse(req.body);
    const result = await cancelPendingCredentialRotation(
      deviceId,
      req.auth!.userId,
      reason,
      req.header("x-request-id") ?? undefined,
    );
    res.json({ data: result });
  },
);

deviceProvisioningRoutes.post(
  "/devices/:deviceId/recovery-provisioning",
  async (req, res) => {
    requireHttpsInProduction(req);
    const deviceId = z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/)
      .parse(req.params.deviceId);
    const { reason } = lifecycleInput.parse(req.body);
    const result = await issueRecoveryProvisioning(
      deviceId,
      req.auth!.userId,
      reason,
      req.header("x-request-id") ?? undefined,
    );
    noStore(res);
    res.status(201).json({ data: result });
  },
);

const adoptionInput = z
  .object({
    reason: z.string().trim().min(8).max(500),
  })
  .strict();

deviceProvisioningRoutes.post(
  "/devices/:deviceId/adopt-discovered",
  async (req, res) => {
    requireHttpsInProduction(req);
    const deviceId = z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/)
      .parse(req.params.deviceId);
    const { reason } = adoptionInput.parse(req.body);
    const result = await adoptDiscoveredDevice(
      deviceId,
      req.auth!.userId,
      reason,
      req.header("x-request-id") ?? undefined,
    );
    noStore(res);
    res.status(201).json({ data: result });
  },
);
