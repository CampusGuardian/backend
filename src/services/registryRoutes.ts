import { Router } from "express";
import { z } from "zod";
import {
  authenticate,
  requireRoles,
  requireGlobalAdmin,
} from "../middleware/authenticate";
import { Location } from "../models/Location";
import { Device } from "../models/Device";
import { AppError } from "../lib/errors";
import {
  createDevice,
  createLocation,
  transitionDevice,
  updateDeviceDetails,
  restoreRetiredDevice,
} from "../services/registryService";
import { AuditEvent } from "../models/AuditEvent";
import { sensorCapabilitySchema } from "../contracts/telemetry";

export const registryRoutes = Router();
registryRoutes.use(authenticate, requireRoles("ADMIN"), requireGlobalAdmin);
const id = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const locationInput = z
  .object({
    locationId: id,
    name: z.string().trim().min(2).max(120),
    type: z.enum(["SITE", "BUILDING", "FLOOR", "ROOM", "UTILITY_AREA"]),
    parentLocationId: id.nullable().optional(),
  })
  .strict();
const sensorListSchema = z
  .array(sensorCapabilitySchema)
  .max(24)
  .superRefine((sensors, ctx) => {
    const sensorIds = new Set<string>();
    const readingKeys = new Set<string>();
    sensors.forEach((sensor, index) => {
      if (sensorIds.has(sensor.sensorId))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "sensorId"],
          message: "sensorId must be unique within a device",
        });
      sensorIds.add(sensor.sensorId);
      sensor.readingKeys.forEach((key) => {
        if (readingKeys.has(key))
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index, "readingKeys"],
            message: `reading key ${key} is assigned to more than one sensor`,
          });
        readingKeys.add(key);
      });
    });
  });
const deviceInput = z
  .object({
    deviceId: id,
    hardwareFamily: z.enum(["ESP8266", "ESP32", "ESP32_C3"]),
    hardwareModel: z.string().trim().max(100).optional(),
    deviceRole: z.enum(["MASTER", "SENSING_NODE"]),
    nodeType: z.enum(["ROOM", "WATER"]),
    firmwareVersion: z.string().max(40).nullable().optional(),
    protocolVersion: z.string().max(20).nullable().optional(),
    schemaVersion: z.number().int().min(1).default(1),
    sensors: sensorListSchema.default([]),
    capabilities: z.array(z.string().min(1).max(64)).max(32).default([]),
  })
  .strict();
registryRoutes.get("/locations", async (_req, res) => {
  const locations = await Location.find({ status: "ACTIVE" })
    .sort({ path: 1 })
    .limit(500)
    .lean();
  res.json({ data: locations });
});
registryRoutes.post("/locations", async (req, res) => {
  const location = await createLocation(
    locationInput.parse(req.body),
    req.auth!.userId,
    req.header("x-request-id") ?? undefined,
  );
  res.status(201).json({ data: location });
});
registryRoutes.get("/devices", async (req, res) => {
  const filter: Record<string, unknown> = {};
  if (req.query.state)
    filter.commissioningState = z
      .enum([
        "UNCLAIMED",
        "PENDING_APPROVAL",
        "CONFIGURING",
        "ACTIVE",
        "QUARANTINED",
        "RETIRED",
      ])
      .parse(req.query.state);
  if (req.query.role)
    filter.deviceRole = z
      .enum(["MASTER", "SENSING_NODE"])
      .parse(req.query.role);
  const devices = await Device.find(filter)
    .sort({ createdAt: -1 })
    .limit(300)
    .lean();
  res.json({ data: devices });
});
registryRoutes.post("/devices", async (req, res) => {
  const input = deviceInput.parse(req.body);
  if (input.deviceRole === "MASTER" && input.nodeType !== "ROOM")
    throw new AppError(
      422,
      "INVALID_MASTER_NODE_TYPE",
      "Master devices must use the internal ROOM registry type",
    );
  const device = await createDevice(
    input,
    req.auth!.userId,
    req.header("x-request-id") ?? undefined,
  );
  res.status(201).json({ data: device });
});
registryRoutes.patch("/devices/:deviceId", async (req, res) => {
  const deviceId = id.parse(req.params.deviceId);
  const body = z.object({
    nodeType: z.enum(["ROOM", "WATER"]).optional(),
    locationId: id.nullable().optional(),
  }).strict().refine(value => Object.keys(value).length > 0, "At least one field is required").parse(req.body ?? {});
  const device = await updateDeviceDetails(deviceId, body, req.auth!.userId, req.header("x-request-id") ?? undefined);
  res.json({ data: device });
});
registryRoutes.post("/devices/:deviceId/:action", async (req, res) => {
  const deviceId = id.parse(req.params.deviceId);
  const action = z
    .enum(["claim", "configure", "approve", "activate", "quarantine"])
    .parse(req.params.action);
  const body = z
    .object({
      locationId: id.optional(),
      masterId: id.optional(),
      nodeType: z.enum(["ROOM", "WATER"]).optional(),
      reason: z.string().trim().min(8).max(500).optional(),
    })
    .strict()
    .parse(req.body ?? {});
  const device = await transitionDevice(
    deviceId,
    action,
    req.auth!.userId,
    body,
    req.header("x-request-id") ?? undefined,
  );
  res.json({ data: device });
});
registryRoutes.get("/devices/:deviceId/audit", async (req, res) => {
  const deviceId = id.parse(req.params.deviceId);
  if (!(await Device.exists({ deviceId })))
    throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  const events = await AuditEvent.find({
    resourceType: "DEVICE",
    resourceId: deviceId,
  })
    .sort({ occurredAt: -1 })
    .limit(100)
    .lean();
  res.json({ data: events });
});


const restoreInput = z.object({ reason: z.string().trim().min(8).max(500) }).strict();
registryRoutes.post("/devices/:deviceId/restore", async (req, res) => {
  const deviceId = id.parse(req.params.deviceId);
  const { reason } = restoreInput.parse(req.body);
  const device = await restoreRetiredDevice(
    deviceId,
    req.auth!.userId,
    reason,
    req.header("x-request-id") ?? undefined,
  );
  res.json({ data: device });
});
