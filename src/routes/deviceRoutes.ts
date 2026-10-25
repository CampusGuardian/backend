import { Router } from "express";
import { z } from "zod";
import { Device } from "../models/Device";
import { Telemetry } from "../models/Telemetry";
import { AppError } from "../lib/errors";

export const deviceRoutes = Router();

// TEMPORARY DEVELOPMENT READ ROUTES. Add authentication, role checks,
// and location-scope authorization before using with real users/devices.
deviceRoutes.get("/", async (_req, res) => {
  const devices = await Device.find().sort({ updatedAt: -1 }).limit(200).lean();
  res.json({ data: devices });
});

deviceRoutes.get("/:deviceId", async (req, res) => {
  const deviceId = z.string().min(3).max(128).parse(req.params.deviceId);
  const device = await Device.findOne({ deviceId }).lean();
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  res.json({ data: device });
});

deviceRoutes.get("/:deviceId/telemetry/latest", async (req, res) => {
  const deviceId = z.string().min(3).max(128).parse(req.params.deviceId);
  const device = await Device.findOne(
    { deviceId },
    { latestTelemetry: 1, status: 1, lastSeen: 1 },
  ).lean();
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  res.json({ data: device });
});

deviceRoutes.get("/:deviceId/telemetry", async (req, res) => {
  const deviceId = z.string().min(3).max(128).parse(req.params.deviceId);
  const limit = Math.min(Math.max(Number(req.query.limit ?? 50), 1), 200);
  const records = await Telemetry.find({ deviceId })
    .sort({ serverReceivedAt: -1 })
    .limit(limit)
    .lean();
  res.json({ data: records, pagination: { limit, returned: records.length } });
});
