import { Router } from "express";
import { z } from "zod";
import {
  authenticate,
  deviceScopeFilter,
  requireRoles,
} from "../middleware/authenticate";
import { Device } from "../models/Device";
import { CommandJob } from "../models/CommandJob";
import { AppError } from "../lib/errors";
import { createConfigurationJobSchema } from "../contracts/configuration";
import {
  createConfigurationJob,
  getDeviceConfiguration,
} from "../services/commandService";
import { publishRealtimeEvent } from "../realtime/events";

export const configurationRoutes = Router();
configurationRoutes.use(authenticate);
const deviceIdSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

async function scopedDevice(
  deviceId: string,
  auth: NonNullable<Express.Request["auth"]>,
) {
  const device = await Device.findOne({
    deviceId,
    ...deviceScopeFilter(auth),
  }).lean();
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  return device;
}

configurationRoutes.get("/devices/:deviceId/config", async (req, res) => {
  const deviceId = deviceIdSchema.parse(req.params.deviceId);
  await scopedDevice(deviceId, req.auth!);
  res.json({ data: await getDeviceConfiguration(deviceId) });
});

configurationRoutes.get(
  "/devices/:deviceId/config/history",
  async (req, res) => {
    const deviceId = deviceIdSchema.parse(req.params.deviceId);
    await scopedDevice(deviceId, req.auth!);
    const jobs = await CommandJob.find({ targetDeviceId: deviceId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json({ data: jobs });
  },
);

configurationRoutes.post(
  "/devices/:deviceId/config-jobs",
  requireRoles("MANAGER", "ADMIN"),
  async (req, res) => {
    const deviceId = deviceIdSchema.parse(req.params.deviceId);
    const device = await scopedDevice(deviceId, req.auth!);
    const body = createConfigurationJobSchema.parse(req.body);
    const requestId = req.header("x-request-id") ?? undefined;
    const result = await createConfigurationJob({
      deviceId,
      ...body,
      actorUserId: req.auth!.userId,
      requestId,
    });
    publishRealtimeEvent(
      "configuration.updated",
      {
        deviceId,
        commandId: (result as any).commandId,
        status: (result as any).status,
        message:
          "Configuration request accepted; application is pending device acknowledgement",
      },
      { locationId: device.locationId, deviceId, correlationId: requestId },
    );
    res
      .status(202)
      .json({
        data: result,
        message:
          "Configuration request accepted for dispatch; hardware application is not yet confirmed",
      });
  },
);

configurationRoutes.get("/config-jobs/:commandId", async (req, res) => {
  const commandId = z.string().uuid().parse(req.params.commandId);
  const job = await CommandJob.findOne({ commandId }).lean();
  if (!job)
    throw new AppError(
      404,
      "COMMAND_NOT_FOUND",
      "Configuration command not found",
    );
  await scopedDevice(job.targetDeviceId, req.auth!);
  res.json({ data: job });
});
