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
import mongoose from "mongoose";
import { DeviceCredential } from "../models/DeviceCredential";
import { DeviceClaim } from "../models/DeviceClaim";
import { DeviceConfiguration } from "../models/DeviceConfiguration";
import { DeviceHealthEvent } from "../models/DeviceHealthEvent";
import { DeviceRuntimeFrame } from "../models/DeviceRuntimeFrame";
import { EnrollmentRecord } from "../models/EnrollmentRecord";
import { EnrollmentSession } from "../models/EnrollmentSession";
import { EnrollmentMqttReceipt } from "../models/EnrollmentMqttReceipt";
import { CommandJob } from "../models/CommandJob";
import { Telemetry } from "../models/Telemetry";
import { DemoTelemetry } from "../models/DemoTelemetry";
import { Incident } from "../models/Incident";
import { MaintenanceTicket } from "../models/MaintenanceTicket";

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


/** Permanently remove a reusable, unassigned sensing node and all device-scoped data. */
registryRoutes.post("/devices/:deviceId/purge", async (req, res) => {
  const deviceId = id.parse(req.params.deviceId);
  const body = z.object({
    confirmDeviceId: z.string().min(3).max(64),
    reason: z.string().trim().min(8).max(500),
  }).strict().parse(req.body ?? {});
  if (body.confirmDeviceId !== deviceId) {
    throw new AppError(400, "DEVICE_ID_CONFIRMATION_MISMATCH", "Type the exact device ID to confirm permanent deletion");
  }
  const device = await Device.findOne({ deviceId }).lean();
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  if (device.deviceRole !== "SENSING_NODE") {
    throw new AppError(409, "MASTER_PURGE_BLOCKED", "Master devices cannot be permanently purged through node cleanup");
  }
  if (device.masterId) {
    throw new AppError(409, "DEVICE_STILL_ASSIGNED", "Unassign the node from its Master before permanent deletion");
  }
  if (!["UNCLAIMED", "RETIRED"].includes(device.commissioningState)) {
    throw new AppError(409, "DEVICE_NOT_PURGEABLE", "Only UNCLAIMED or RETIRED nodes with no Master assignment can be purged");
  }

  const session = await mongoose.startSession();
  const deleted: Record<string, number> = {};
  try {
    await session.withTransaction(async () => {
      const current = await Device.findOne({ deviceId }).session(session).lean();
      if (!current) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
      if (current.deviceRole !== "SENSING_NODE" || current.masterId ||
          !["UNCLAIMED", "RETIRED"].includes(current.commissioningState)) {
        throw new AppError(409, "DEVICE_STATE_CHANGED", "Device became assigned or commissioned; purge was cancelled");
      }
      const incidentRows = await Incident.find({ deviceId }, { incidentId: 1 }).session(session).lean();
      const incidentIds = incidentRows.map((row) => row.incidentId);
      const purge = async (name: string, operation: Promise<{ deletedCount?: number | null }>) => {
        const result = await operation;
        deleted[name] = result.deletedCount ?? 0;
      };
      await purge("maintenanceTicketsByDevice", MaintenanceTicket.deleteMany({ deviceId }).session(session));
      if (incidentIds.length) await purge("maintenanceTicketsByIncident", MaintenanceTicket.deleteMany({ incidentId: { $in: incidentIds } }).session(session));
      await purge("incidents", Incident.deleteMany({ deviceId }).session(session));
      await purge("deviceCredentials", DeviceCredential.deleteMany({ deviceId }).session(session));
      await purge("deviceClaims", DeviceClaim.deleteMany({ deviceId }).session(session));
      await purge("deviceConfigurations", DeviceConfiguration.deleteMany({ deviceId }).session(session));
      await purge("deviceHealthEvents", DeviceHealthEvent.deleteMany({ deviceId }).session(session));
      await purge("deviceRuntimeFrames", DeviceRuntimeFrame.deleteMany({ deviceId }).session(session));
      await purge("enrollmentRecords", EnrollmentRecord.deleteMany({ deviceId }).session(session));
      await purge("enrollmentSessions", EnrollmentSession.deleteMany({ deviceId }).session(session));
      await purge("enrollmentMqttReceipts", EnrollmentMqttReceipt.deleteMany({ deviceId }).session(session));
      await purge("commandJobs", CommandJob.deleteMany({ targetDeviceId: deviceId }).session(session));
      await purge("telemetry", Telemetry.deleteMany({ deviceId }).session(session));
      await purge("demoTelemetry", DemoTelemetry.deleteMany({ deviceId }).session(session));
      await purge("deviceAuditEvents", AuditEvent.deleteMany({ resourceType: "DEVICE", resourceId: deviceId }).session(session));
      await purge("device", Device.deleteOne({ deviceId }).session(session));
      // Keep one metadata-only tombstone in the same transaction as the purge.
      await AuditEvent.create([{
        actorUserId: req.auth!.userId,
        action: "DEVICE_PERMANENTLY_PURGED",
        resourceType: "DEVICE",
        resourceId: deviceId,
        before: { deviceRole: device.deviceRole, hardwareFamily: device.hardwareFamily, commissioningState: device.commissioningState, status: device.status },
        after: null,
        reason: body.reason,
        requestId: req.header("x-request-id") ?? null,
        occurredAt: new Date(),
      }], { session });
    });
    res.json({ data: {
      deviceId, purged: true, reusable: true, deleted,
      note: "Database records were removed. Physical EEPROM/flash was not erased; reset or reprovision the board before authenticating with a newly issued credential.",
    }});
  } finally {
    await session.endSession();
  }
});
