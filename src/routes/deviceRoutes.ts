import { Router } from "express";
import { z } from "zod";
import { Device } from "../models/Device";
import { Telemetry } from "../models/Telemetry";
import { DeviceRuntimeFrame } from "../models/DeviceRuntimeFrame";
import { DeviceHealthEvent } from "../models/DeviceHealthEvent";
import { Location } from "../models/Location";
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

// Scope-filtered location catalogue for resident, worker and manager views.
// Global admins also receive the complete active location hierarchy.
deviceRoutes.get("/locations", async (req, res) => {
  const locations = await Location.find({
    status: "ACTIVE",
    ...deviceScopeFilter(req.auth!),
  })
    .sort({ path: 1 })
    .limit(500)
    .lean();
  res.json({ data: locations });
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
      latestRuntimeFrame: 1,
      latestHealth: 1,
      status: 1,
      lastSeen: 1,
      lastHealthReason: 1,
      currentBootId: 1,
      currentBootCounter: 1,
      currentSequence: 1,
    },
  ).lean();
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");

  let latestTelemetry = device.latestTelemetry ?? null;
  if (!latestTelemetry) {
    // Backfill the API response from already-persisted runtime frames so nodes
    // accepted before this patch become visible without reflashing or replaying.
    const frame = await DeviceRuntimeFrame.findOne({ deviceId, packetType: "telemetry" })
      .sort({ serverReceivedAt: -1 })
      .lean();
    if (frame) {
      latestTelemetry = {
        channel1: frame.values?.[0] ?? null,
        channel2: frame.values?.[1] ?? null,
        channel3: frame.values?.[2] ?? null,
        values: frame.values,
        packetType: frame.packetType,
        sequence: frame.sequence,
        bootCounter: frame.bootCounter,
        bootId: frame.bootId,
        uptimeMs: frame.uptimeMs,
        receivedAt: frame.serverReceivedAt,
        serverReceivedAt: frame.serverReceivedAt,
      };
      await Device.updateOne(
        { deviceId, latestTelemetry: null },
        { $set: { latestTelemetry } },
      );
    }
  }

  res.set("Cache-Control", "no-store, no-cache, must-revalidate");
  res.json({ data: { ...device, latestTelemetry } });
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
  // Authenticated runtime frames are the canonical store for the current
  // ESP-NOW -> Master -> MQTT runtime protocol. The legacy Telemetry collection
  // is populated by the older node.telemetry MQTT contract and is not used by
  // the current runtime.frame publisher.
  const runtimeFrames = await DeviceRuntimeFrame.find({
    deviceId,
    packetType: "telemetry",
  })
    .sort({ serverReceivedAt: -1 })
    .limit(limit)
    .lean();

  // Keep the response shape consumed by the Expo monitoring screen while
  // exposing the original three raw channels without inventing sensor units.
  const runtimeRecords = runtimeFrames.map((frame: any) => ({
    _id: frame._id,
    deviceId: frame.deviceId,
    masterId: frame.masterId,
    keyVersion: frame.keyVersion,
    bootCounter: frame.bootCounter,
    bootId: frame.bootId,
    sequence: frame.sequence,
    uptimeMs: frame.uptimeMs,
    packetType: frame.packetType,
    values: frame.values,
    readings: {
      channel1: frame.values?.[0] ?? null,
      channel2: frame.values?.[1] ?? null,
      channel3: frame.values?.[2] ?? null,
    },
    serverReceivedAt: frame.serverReceivedAt,
  }));

  // Preserve any older records as a fallback, but never let the legacy
  // collection hide newer authenticated runtime data.
  const records = runtimeRecords.length
    ? runtimeRecords
    : await Telemetry.find({ deviceId })
        .sort({ serverReceivedAt: -1 })
        .limit(limit)
        .lean();
  res.set("Cache-Control", "no-store, no-cache, must-revalidate");
  res.json({ data: records, pagination: { limit, returned: records.length } });
});
