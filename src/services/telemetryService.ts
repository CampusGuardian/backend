import { Telemetry } from "../models/Telemetry";
import { Device } from "../models/Device";
import type { TelemetryMessage } from "../contracts/telemetry";
import { logger } from "../lib/logger";

export async function ingestTelemetry(message: TelemetryMessage) {
  const receivedAt = new Date();

  // A payload's claimed location is not authoritative. This initial slice
  // rejects unregistered devices and requires payload identity to match the registry.
  const device = await Device.findOne({ deviceId: message.deviceId }).lean();
  if (!device) {
    logger.warn(
      { deviceId: message.deviceId },
      "Telemetry from unknown device rejected",
    );
    return { accepted: false as const, reason: "UNKNOWN_DEVICE" };
  }
  if (device.commissioningState !== "ACTIVE") {
    return { accepted: false as const, reason: "DEVICE_NOT_ACTIVE" };
  }
  if (device.masterId && device.masterId !== message.masterId) {
    return { accepted: false as const, reason: "MASTER_MISMATCH" };
  }
  if (device.siteId && device.siteId !== message.siteId) {
    return { accepted: false as const, reason: "SITE_MISMATCH" };
  }

  const record = {
    ...message,
    // Registry location wins over firmware-reported location.
    siteId: device.siteId ?? message.siteId,
    buildingId: device.buildingId ?? message.buildingId,
    floorId: device.floorId ?? message.floorId,
    locationId: device.locationId ?? message.locationId,
    eventTime: message.eventTime ? new Date(message.eventTime) : null,
    masterReceivedAt: message.masterReceivedAt
      ? new Date(message.masterReceivedAt)
      : null,
    serverReceivedAt: receivedAt,
    quality: message.quality ?? "VALID",
    simulated: message.simulated ?? false,
  };

  try {
    await Telemetry.create(record);
  } catch (err: any) {
    if (err?.code === 11000) {
      return { accepted: true as const, duplicate: true };
    }
    throw err;
  }

  // Do not let an older/out-of-order message overwrite the current snapshot.
  const latest = device.latestTelemetry as any;
  const isNewer =
    !latest ||
    (message.bootId && latest.bootId !== message.bootId) ||
    message.sequence > Number(latest.sequence ?? -1);

  await Device.updateOne(
    { deviceId: message.deviceId },
    {
      $set: {
        lastSeen: receivedAt,
        ...(isNewer
          ? {
              latestTelemetry: {
                messageId: message.messageId,
                sequence: message.sequence,
                bootId: message.bootId ?? null,
                readings: message.readings,
                quality: message.quality ?? "VALID",
                simulated: message.simulated ?? false,
                serverReceivedAt: receivedAt,
              },
              status: "ONLINE",
            }
          : {}),
      },
    },
  );

  return { accepted: true as const, duplicate: false };
}
