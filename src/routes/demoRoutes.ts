import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env";
import { AppError } from "../lib/errors";
import { Device } from "../models/Device";
import { Location } from "../models/Location";
import { DeviceConfiguration } from "../models/DeviceConfiguration";
import { DemoTelemetry } from "../models/DemoTelemetry";
import { authenticate } from "../middleware/authenticate";
import { publishExpoCommissioningCommand } from "../services/mqttService";

export const demoRoutes = Router();

// Demo workflows are simplified, but the HTTP API still requires a valid user session.
demoRoutes.use((_req, _res, next) => {
  if (!env.EXPO_DEMO_MODE) return next(new AppError(404, "NOT_FOUND", "Not found"));
  next();
});
demoRoutes.use(authenticate);

const deviceIdSchema = z.string().trim().min(3).max(64).regex(/^[A-Za-z0-9_-]+$/);
const locationIdSchema = z.string().trim().min(2).max(64).regex(/^[A-Za-z0-9_-]+$/);
const profileSchema = z.enum(["ROOM", "WATER", "LAUNDRY"]);

// Seed a small location tree without requiring the production admin workflow.
demoRoutes.post("/setup", async (req, res) => {
  const input = z.object({
    siteId: locationIdSchema.default(env.EXPO_SITE_ID),
    buildingId: locationIdSchema.default(env.EXPO_BUILDING_ID),
    floors: z.array(z.object({ floorId: locationIdSchema, rooms: z.array(locationIdSchema) })).default([
      { floorId: "FLOOR_1", rooms: ["ROOM_101"] },
      { floorId: "FLOOR_2", rooms: ["ROOM_201"] },
    ]),
    waterLocationId: locationIdSchema.default("WATER_MAIN"),
  }).strict().parse(req.body ?? {});
  const rows: any[] = [
    { locationId: input.siteId, name: input.siteId, type: "SITE", parentLocationId: null, siteId: input.siteId, buildingId: null, floorId: null, path: [input.siteId] },
    { locationId: input.buildingId, name: input.buildingId, type: "BUILDING", parentLocationId: input.siteId, siteId: input.siteId, buildingId: input.buildingId, floorId: null, path: [input.siteId, input.buildingId] },
  ];
  for (const floor of input.floors) {
    rows.push({ locationId: floor.floorId, name: floor.floorId, type: "FLOOR", parentLocationId: input.buildingId, siteId: input.siteId, buildingId: input.buildingId, floorId: floor.floorId, path: [input.siteId, input.buildingId, floor.floorId] });
    for (const room of floor.rooms) rows.push({ locationId: room, name: room, type: "ROOM", parentLocationId: floor.floorId, siteId: input.siteId, buildingId: input.buildingId, floorId: floor.floorId, path: [input.siteId, input.buildingId, floor.floorId, room] });
  }
  rows.push({ locationId: input.waterLocationId, name: input.waterLocationId, type: "UTILITY_AREA", parentLocationId: input.buildingId, siteId: input.siteId, buildingId: input.buildingId, floorId: null, path: [input.siteId, input.buildingId, input.waterLocationId] });
  for (const row of rows) await Location.updateOne({ locationId: row.locationId }, { $set: row }, { upsert: true });
  res.json({ data: { createdOrUpdated: rows.length, locations: rows.map((r) => r.locationId), topology: { siteId: input.siteId, buildingId: input.buildingId, floors: input.floors.map(f => ({ floorId: f.floorId, rooms: f.rooms })), waterLocationId: input.waterLocationId } } });
});

demoRoutes.get("/overview", async (_req, res) => {
  const [devices, locations, latestTelemetry] = await Promise.all([
    Device.find({}).sort({ updatedAt: -1 }).limit(200).lean(),
    Location.find({ status: "ACTIVE" }).sort({ path: 1 }).limit(300).lean(),
    DemoTelemetry.find({}).sort({ receivedAt: -1 }).limit(50).lean(),
  ]);
  res.json({ data: { devices, locations, latestTelemetry } });
});

demoRoutes.post("/discovery", async (req, res) => {
  const input = z.object({ deviceId: deviceIdSchema, masterId: deviceIdSchema, macAddress: z.string().trim().max(24).optional(), hardwareFamily: z.enum(["ESP8266", "ESP32", "ESP32_C3"]).default("ESP8266"), firmwareVersion: z.string().max(40).optional() }).strict().parse(req.body);
  let device = await Device.findOne({ deviceId: input.deviceId });
  if (!device) {
    device = await Device.create({ deviceId: input.deviceId, hardwareFamily: input.hardwareFamily, deviceRole: "SENSING_NODE", nodeType: "ROOM", masterId: input.masterId, commissioningState: "UNCLAIMED", status: "ONLINE", lastSeen: new Date(), firmwareVersion: input.firmwareVersion ?? null, capabilities: input.macAddress ? [`MAC:${input.macAddress}`] : [] });
  } else {
    device.masterId = input.masterId;
    device.status = "ONLINE";
    device.lastSeen = new Date();
    if (input.macAddress) device.capabilities = [...new Set([...(device.capabilities as string[]), `MAC:${input.macAddress}`])];
    await device.save();
  }
  res.status(200).json({ data: { deviceId: device.deviceId, masterId: device.masterId, commissioningState: device.commissioningState, status: device.status } });
});

demoRoutes.post("/commission", async (req, res) => {
  const input = z.object({ deviceId: deviceIdSchema, masterId: deviceIdSchema, locationId: locationIdSchema, profile: profileSchema }).strict().parse(req.body);
  const [device, location] = await Promise.all([Device.findOne({ deviceId: input.deviceId, deviceRole: "SENSING_NODE" }), Location.findOne({ locationId: input.locationId, status: "ACTIVE" })]);
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Discovered node not found");
  if (!location) throw new AppError(404, "LOCATION_NOT_FOUND", "Location not found; run Expo setup first");
  if ((input.profile === "ROOM" && location.type !== "ROOM") || (input.profile === "WATER" && location.type !== "UTILITY_AREA")) throw new AppError(422, "PROFILE_LOCATION_MISMATCH", "ROOM profile requires a ROOM location; WATER profile requires a UTILITY_AREA location");
  if (!location.siteId || !location.buildingId) throw new AppError(422, "LOCATION_INCOMPLETE", "Location must belong to a configured site and building; run Expo setup again");
  if (device.masterId && device.masterId !== input.masterId) throw new AppError(409, "MASTER_MISMATCH", "Node belongs to a different Master");
  const config = await DeviceConfiguration.findOneAndUpdate({ deviceId: input.deviceId }, { $inc: { desiredConfigVersion: 1 }, $set: { desiredSettings: { profile: input.profile, locationId: input.locationId, masterId: input.masterId }, updatedAt: new Date(), updatedBy: "EXPO_DEMO" }, $setOnInsert: { appliedConfigVersion: 0, appliedSettings: {} } }, { new: true, upsert: true, setDefaultsOnInsert: true });
  device.masterId = input.masterId;
  device.locationId = input.locationId;
  device.nodeType = input.profile;
  device.siteId = location.siteId;
  device.buildingId = location.buildingId;
  device.floorId = location.floorId;
  device.configVersion = config.desiredConfigVersion;
  device.commissioningState = "CONFIGURING";
  await device.save();
  const commandId = `CMD-${input.deviceId}-${config.desiredConfigVersion}`;
  await publishExpoCommissioningCommand({
    siteId: location.siteId,
    masterId: input.masterId,
    envelope: {
      type: "node.configure", schemaVersion: 1, commandId,
      deviceId: input.deviceId, configVersion: config.desiredConfigVersion,
      configuration: {
        profile: input.profile, siteId: location.siteId,
        buildingId: location.buildingId, floorId: location.floorId ?? "WATER_ZONE",
        locationId: location.locationId,
      },
    },
  });
  res.status(202).json({ data: { deviceId: input.deviceId, masterId: input.masterId, commandId, configVersion: config.desiredConfigVersion, status: "CONFIGURING", configuration: config.desiredSettings } });
});

demoRoutes.post("/commission-result", async (req, res) => {
  const input = z.object({ deviceId: deviceIdSchema, configVersion: z.number().int().min(1), success: z.boolean(), message: z.string().max(240).optional() }).strict().parse(req.body);
  const device = await Device.findOne({ deviceId: input.deviceId, configVersion: input.configVersion });
  const config = await DeviceConfiguration.findOne({ deviceId: input.deviceId, desiredConfigVersion: input.configVersion });
  if (!device || !config) throw new AppError(404, "CONFIGURATION_NOT_FOUND", "Pending configuration was not found");
  if (input.success) {
    config.appliedConfigVersion = input.configVersion;
    config.appliedSettings = config.desiredSettings;
    device.commissioningState = "ACTIVE";
    device.status = "ONLINE";
  } else {
    device.commissioningState = "UNCLAIMED";
  }
  await Promise.all([config.save(), device.save()]);
  res.json({ data: { deviceId: input.deviceId, configVersion: input.configVersion, commissioningState: device.commissioningState, success: input.success, message: input.message ?? null } });
});

demoRoutes.post("/telemetry", async (req, res) => {
  const input = z.object({ deviceId: deviceIdSchema, masterId: deviceIdSchema.optional(), profile: profileSchema.optional(), sequence: z.number().int().min(0).default(0), readings: z.record(z.union([z.number(), z.string(), z.boolean(), z.null()])) }).strict().parse(req.body);
  const device = await Device.findOne({ deviceId: input.deviceId });
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  const receivedAt = new Date();
  const record = await DemoTelemetry.create({ ...input, profile: input.profile ?? device.nodeType, receivedAt });
  device.status = "ONLINE";
  device.lastSeen = receivedAt;
  device.latestTelemetry = { ...input.readings, receivedAt, sequence: input.sequence };
  await device.save();
  res.status(201).json({ data: { accepted: true, telemetryId: record._id, deviceId: input.deviceId, receivedAt } });
});

demoRoutes.get("/devices/:deviceId/config", async (req, res) => {
  const deviceId = deviceIdSchema.parse(req.params.deviceId);
  const config = await DeviceConfiguration.findOne({ deviceId }).lean();
  if (!config) throw new AppError(404, "CONFIGURATION_NOT_FOUND", "Configuration not found");
  res.json({ data: config });
});

demoRoutes.get("/devices/:deviceId/telemetry", async (req, res) => {
  const deviceId = deviceIdSchema.parse(req.params.deviceId);
  const rows = await DemoTelemetry.find({ deviceId }).sort({ receivedAt: -1 }).limit(100).lean();
  res.json({ data: rows });
});
