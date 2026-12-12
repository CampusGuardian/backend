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
registryRoutes.patch("/locations/:locationId", async (req, res) => {
  const locationId = id.parse(req.params.locationId);
  const body = z.object({ name: z.string().trim().min(2).max(120) }).strict().parse(req.body);
  const location = await Location.findOne({ locationId, status: "ACTIVE" });
  if (!location) throw new AppError(404, "LOCATION_NOT_FOUND", "Location not found");
  const before = location.toObject();
  location.name = body.name;
  await location.save();
  await AuditEvent.create({
    actorUserId: req.auth!.userId,
    action: "LOCATION_RENAMED",
    resourceType: "LOCATION",
    resourceId: locationId,
    before,
    after: location.toObject(),
    requestId: req.header("x-request-id") ?? null,
  });
  res.json({ data: location });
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
    locationId: id.optional(),
    sensors: sensorListSchema.optional(),
    capabilities: z.array(z.string().min(1).max(64)).max(32).optional(),
  }).strict().refine(value => Object.keys(value).length > 0, "At least one editable field is required").parse(req.body);
  const device = await Device.findOne({ deviceId });
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  if (device.deviceRole !== "SENSING_NODE") throw new AppError(422, "MASTER_EDIT_NOT_SUPPORTED", "Use the Master commissioning workflow to edit Master devices");
  if (["RETIRED", "QUARANTINED"].includes(device.commissioningState)) throw new AppError(409, "DEVICE_NOT_EDITABLE", "Retired or quarantined devices cannot be edited");
  const before = device.toObject();
  const profileChanged = Boolean(body.nodeType && body.nodeType !== device.nodeType);
  const nextType = body.nodeType ?? device.nodeType;
  const nextLocationId = body.locationId ?? device.locationId;
  if (body.nodeType || body.locationId) {
    const location = await Location.findOne({ locationId: nextLocationId, status: "ACTIVE" }).lean();
    const expectedType = nextType === "ROOM" ? "ROOM" : "UTILITY_AREA";
    if (!location || location.type !== expectedType) throw new AppError(422, "INVALID_DEVICE_LOCATION", `${nextType} nodes require an active ${expectedType} location`);
    const master = device.masterId ? await Device.findOne({ deviceId: device.masterId, deviceRole: "MASTER", commissioningState: "ACTIVE" }).lean() : null;
    if (!master) throw new AppError(409, "MASTER_NOT_ACTIVE", "The assigned Master must be ACTIVE before changing node assignment");
    if (master.siteId && location.siteId && master.siteId !== location.siteId) throw new AppError(422, "MASTER_SITE_MISMATCH", "Node and Master must belong to the same site");
    device.siteId = location.siteId;
    device.buildingId = location.buildingId;
    device.floorId = location.floorId;
    device.locationId = location.locationId;
  }
  if (body.nodeType && body.nodeType !== device.nodeType) {
    device.nodeType = body.nodeType;
    // A profile change is metadata-only until the firmware config transport exists.
    // Never leave the node ACTIVE while its physical profile may disagree.
    device.commissioningState = "CONFIGURING";
    device.status = "UNKNOWN";
    device.lastHealthReason = "PROFILE_CHANGE_REQUIRES_HARDWARE_CONFIGURATION";
  }
  if (body.sensors) device.sensors = body.sensors as any;
  if (body.capabilities) device.capabilities = body.capabilities as any;
  await device.save();
  await AuditEvent.create({
    actorUserId: req.auth!.userId,
    action: "DEVICE_METADATA_UPDATED",
    resourceType: "DEVICE",
    resourceId: deviceId,
    before,
    after: device.toObject(),
    requestId: req.header("x-request-id") ?? null,
  });
  res.json({ data: device, requiresReconfiguration: profileChanged });
});

registryRoutes.post("/devices/:deviceId/:action", async (req, res) => {
  const deviceId = id.parse(req.params.deviceId);
  const action = z
    .enum(["claim", "configure", "approve", "activate", "quarantine", "retire"])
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
