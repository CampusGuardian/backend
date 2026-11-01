import { Router } from "express";
import { z } from "zod";
import { Device } from "../models/Device";
import { Telemetry } from "../models/Telemetry";
import { DeviceHealthEvent } from "../models/DeviceHealthEvent";
import { AppError } from "../lib/errors";
import { authenticate, deviceScopeFilter } from "../middleware/authenticate";

export const deviceRoutes = Router();

// All device reads require a live session and are constrained to the caller's assigned resource scope.
deviceRoutes.use(authenticate);
deviceRoutes.get("/health/summary", async (req, res) => {
  const scope = deviceScopeFilter(req.auth!);
  const statuses = [
    "ONLINE",
    "STALE",
    "OFFLINE",
    "UNHEALTHY",
    "DISABLED",
    "UNKNOWN",
  ] as const;
  const counts = await Promise.all(
    statuses.map(async (status) => ({
      status,
      count: await Device.countDocuments({ ...scope, status }),
    })),
  );
  res.json({
    data: {
      counts,
      total: counts.reduce((sum, item) => sum + item.count, 0),
      generatedAt: new Date().toISOString(),
    },
  });
});

deviceRoutes.get("/", async (req, res) => {
  const devices = await Device.find(deviceScopeFilter(req.auth!))
    .sort({ updatedAt: -1 })
    .limit(200)
    .lean();
  res.json({ data: devices });
});

deviceRoutes.get("/:deviceId", async (req, res) => {
  const deviceId = z.string().min(3).max(128).parse(req.params.deviceId);
  const device = await Device.findOne({
    deviceId,
    ...deviceScopeFilter(req.auth!),
  }).lean();
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  res.json({ data: device });
});

deviceRoutes.get("/:deviceId/telemetry/latest", async (req, res) => {
  const deviceId = z.string().min(3).max(128).parse(req.params.deviceId);
  const device = await Device.findOne(
    { deviceId, ...deviceScopeFilter(req.auth!) },
    {
      latestTelemetry: 1,
      latestHealth: 1,
      status: 1,
      lastSeen: 1,
      lastHealthReason: 1,
      currentBootId: 1,
      currentSequence: 1,
    },
  ).lean();
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  res.json({ data: device });
});

deviceRoutes.get("/:deviceId/health/history", async (req, res) => {
  const deviceId = z.string().min(3).max(128).parse(req.params.deviceId);
  const limit = Math.min(Math.max(Number(req.query.limit ?? 50), 1), 200);
  const allowedDevice = await Device.exists({
    deviceId,
    ...deviceScopeFilter(req.auth!),
  });
  if (!allowedDevice)
    throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  const records = await DeviceHealthEvent.find({ deviceId })
    .sort({ serverReceivedAt: -1 })
    .limit(limit)
    .lean();
  res.json({ data: records, pagination: { limit, returned: records.length } });
});

deviceRoutes.get("/:deviceId/telemetry", async (req, res) => {
  const deviceId = z.string().min(3).max(128).parse(req.params.deviceId);
  const limit = Math.min(Math.max(Number(req.query.limit ?? 50), 1), 200);
  const allowedDevice = await Device.exists({
    deviceId,
    ...deviceScopeFilter(req.auth!),
  });
  if (!allowedDevice)
    throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  const records = await Telemetry.find({ deviceId })
    .sort({ serverReceivedAt: -1 })
    .limit(limit)
    .lean();
  res.json({ data: records, pagination: { limit, returned: records.length } });
});
