import { Device } from "../models/Device";
import { hasSensorFault } from "../contracts/telemetry";
import { publishRealtimeEvent } from "../realtime/events";

export type DeviceHealthStatus =
  | "ONLINE"
  | "STALE"
  | "OFFLINE"
  | "UNHEALTHY"
  | "DISABLED"
  | "UNKNOWN";

export function evaluateDeviceHealth(input: {
  commissioningState: string;
  lastSeen?: Date | null;
  faultReported?: boolean;
  now?: Date;
  staleAfterSeconds: number;
  offlineAfterSeconds: number;
}): { status: DeviceHealthStatus; reason: string } {
  if (["QUARANTINED", "RETIRED"].includes(input.commissioningState))
    return { status: "DISABLED", reason: "DEVICE_NOT_OPERATIONAL" };
  if (input.commissioningState !== "ACTIVE")
    return { status: "UNKNOWN", reason: "NOT_COMMISSIONED" };
  if (input.faultReported)
    return { status: "UNHEALTHY", reason: "DEVICE_OR_SENSOR_REPORTED_FAULT" };
  if (!input.lastSeen)
    return { status: "UNKNOWN", reason: "NO_TRUSTWORTHY_HEALTH_OR_TELEMETRY" };
  const ageSeconds = Math.max(
    0,
    (+(input.now ?? new Date()) - +input.lastSeen) / 1000,
  );
  if (ageSeconds > input.offlineAfterSeconds)
    return { status: "OFFLINE", reason: "HEARTBEAT_TIMEOUT" };
  if (ageSeconds > input.staleAfterSeconds)
    return {
      status: "STALE",
      reason: "LAST_VALID_MESSAGE_OLDER_THAN_ONLINE_WINDOW",
    };
  return { status: "ONLINE", reason: "RECENT_VALID_HEALTH_OR_TELEMETRY" };
}

export async function refreshDeviceHealth(
  staleAfterSeconds: number,
  offlineAfterSeconds: number,
) {
  const now = new Date();
  const devices = await Device.find({ commissioningState: "ACTIVE" })
    .select(
      "deviceId commissioningState lastSeen latestTelemetry latestHealth status locationId",
    )
    .lean();
  const nextStatuses: DeviceHealthStatus[] = [];
  const operations = devices.map((device) => {
    const telemetryAt = (device.latestTelemetry as any)?.serverReceivedAt
      ? new Date((device.latestTelemetry as any).serverReceivedAt)
      : null;
    const healthAt = (device.latestHealth as any)?.serverReceivedAt
      ? new Date((device.latestHealth as any).serverReceivedAt)
      : null;
    const healthIsLatest =
      !!healthAt && (!telemetryAt || healthAt >= telemetryAt);
    const latestHealth = device.latestHealth as any;
    const latestTelemetry = device.latestTelemetry as any;
    const faultReported = healthIsLatest
      ? latestHealth?.health?.overall === "FAULT" ||
        latestHealth?.health?.overall === "DEGRADED" ||
        latestHealth?.health?.storage === "FAULT" ||
        latestHealth?.health?.storage === "DEGRADED" ||
        latestHealth?.health?.watchdog === "FAULT" ||
        latestHealth?.health?.watchdog === "DEGRADED" ||
        latestHealth?.health?.connectivity?.espNow === "DISCONNECTED" ||
        latestHealth?.health?.connectivity?.mqtt === "DISCONNECTED" ||
        latestHealth?.health?.connectivity?.espNow === "DEGRADED" ||
        latestHealth?.health?.connectivity?.mqtt === "DEGRADED" ||
        Object.values(latestHealth?.health?.sensors ?? {}).some(
          (state: any) => state === "FAULT" || state === "DEGRADED",
        )
      : latestTelemetry?.sensorStates
        ? hasSensorFault(latestTelemetry.sensorStates)
        : false;
    const health = evaluateDeviceHealth({
      commissioningState: device.commissioningState,
      lastSeen: device.lastSeen,
      faultReported,
      now,
      staleAfterSeconds,
      offlineAfterSeconds,
    });
    nextStatuses.push(health.status);
    return {
      updateOne: {
        filter: { deviceId: device.deviceId },
        update: {
          $set: { status: health.status, lastHealthReason: health.reason },
        },
      },
    };
  });
  if (operations.length) {
    await Device.bulkWrite(operations, { ordered: false });
    for (let i = 0; i < devices.length; i += 1) {
      const previous = devices[i].status;
      const next = nextStatuses[i];
      if (previous !== next && (next === "OFFLINE" || next === "ONLINE")) {
        publishRealtimeEvent(
          next === "OFFLINE" ? "device.offline" : "device.online",
          {
            deviceId: devices[i].deviceId,
            status: next,
            lastSeen: devices[i].lastSeen ?? null,
            changedAt: now.toISOString(),
          },
          { locationId: devices[i].locationId, deviceId: devices[i].deviceId },
        );
      }
    }
  }
  await Device.updateMany(
    { commissioningState: { $in: ["QUARANTINED", "RETIRED"] } },
    {
      $set: { status: "DISABLED", lastHealthReason: "DEVICE_NOT_OPERATIONAL" },
    },
  );
  return { checked: devices.length, at: now };
}
