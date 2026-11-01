import { Telemetry } from "../models/Telemetry";
import { Device } from "../models/Device";
import { DeviceHealthEvent } from "../models/DeviceHealthEvent";
import type { HealthMessage, TelemetryMessage } from "../contracts/telemetry";
import {
  hasSensorFault,
  validateReadingsAgainstCapabilities,
} from "../contracts/telemetry";
import { logger } from "../lib/logger";
import { publishRealtimeEvent } from "../realtime/events";

type TopicContext = {
  siteId: string;
  floorId: string;
  nodeType: string;
  deviceId: string;
};

async function validateRegisteredDevice(
  message: {
    deviceId: string;
    masterId: string;
    firmwareVersion: string;
    protocolVersion: string;
    configVersion: number;
  },
  topic: TopicContext,
) {
  if (topic.deviceId !== message.deviceId)
    return { ok: false as const, reason: "TOPIC_DEVICE_MISMATCH" };
  const device = await Device.findOne({ deviceId: message.deviceId }).lean();
  if (!device) return { ok: false as const, reason: "UNKNOWN_DEVICE" };
  if (device.commissioningState !== "ACTIVE")
    return { ok: false as const, reason: "DEVICE_NOT_ACTIVE" };
  if (device.siteId !== topic.siteId || device.floorId !== topic.floorId)
    return { ok: false as const, reason: "TOPIC_LOCATION_MISMATCH" };
  const expectedTopicNodeType =
    device.deviceRole === "MASTER" ? "MASTER" : device.nodeType;
  if (expectedTopicNodeType !== topic.nodeType)
    return { ok: false as const, reason: "TOPIC_NODE_TYPE_MISMATCH" };
  if (
    device.firmwareVersion &&
    device.firmwareVersion !== message.firmwareVersion
  )
    return { ok: false as const, reason: "FIRMWARE_VERSION_MISMATCH" };
  if (
    device.protocolVersion &&
    device.protocolVersion !== message.protocolVersion
  )
    return { ok: false as const, reason: "PROTOCOL_VERSION_MISMATCH" };
  if (device.configVersion !== message.configVersion)
    return { ok: false as const, reason: "CONFIG_VERSION_MISMATCH" };

  if (device.deviceRole === "MASTER") {
    if (message.masterId !== device.deviceId)
      return { ok: false as const, reason: "MASTER_SELF_ID_MISMATCH" };
  } else {
    if (device.masterId !== message.masterId)
      return { ok: false as const, reason: "MASTER_MISMATCH" };
    const master = await Device.findOne({
      deviceId: message.masterId,
      deviceRole: "MASTER",
      commissioningState: "ACTIVE",
      siteId: device.siteId,
    })
      .select("deviceId")
      .lean();
    if (!master)
      return {
        ok: false as const,
        reason: "MASTER_NOT_ACTIVE_OR_NOT_REGISTERED",
      };
  }
  return { ok: true as const, device };
}

async function advanceCurrentDeviceState(
  deviceId: string,
  bootId: string,
  sequence: number,
  uptimeMs: number,
  updateFields: Record<string, unknown>,
): Promise<"CURRENT" | "DELAYED" | "DUPLICATE"> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await Device.findOne({ deviceId })
      .select("currentBootId currentSequence currentUptimeMs")
      .lean();
    if (!current) return "DELAYED";
    const firstBoot = !current.currentBootId;
    const sameBoot = current.currentBootId === bootId;
    if (sameBoot && sequence === Number(current.currentSequence ?? -1))
      return "DUPLICATE";
    const rebootCandidate =
      !sameBoot &&
      !firstBoot &&
      Number(current.currentUptimeMs ?? 0) > uptimeMs;
    const isNewer =
      firstBoot ||
      (sameBoot && sequence > Number(current.currentSequence ?? -1)) ||
      rebootCandidate;
    if (!isNewer) return "DELAYED";
    const filter: Record<string, unknown> = {
      deviceId,
      currentBootId: current.currentBootId ?? null,
      currentSequence:
        current.currentSequence === undefined
          ? { $in: [-1, null] }
          : current.currentSequence,
      currentUptimeMs:
        current.currentUptimeMs === undefined
          ? { $in: [0, null] }
          : current.currentUptimeMs,
    };
    const result = await Device.updateOne(filter, {
      $set: {
        currentBootId: bootId,
        currentSequence: sequence,
        currentUptimeMs: uptimeMs,
        ...updateFields,
      },
    });
    if (result.modifiedCount) return "CURRENT";
  }
  return "DELAYED";
}

export async function ingestTelemetry(
  message: TelemetryMessage,
  topic: TopicContext,
) {
  const receivedAt = new Date();
  const validation = await validateRegisteredDevice(message, topic);
  if (!validation.ok)
    return { accepted: false as const, reason: validation.reason };
  const device = validation.device;
  if (device.deviceRole !== "SENSING_NODE")
    return {
      accepted: false as const,
      reason: "MASTER_CANNOT_SEND_SENSOR_TELEMETRY",
    };
  const capabilityCheck = validateReadingsAgainstCapabilities(
    message.readings,
    message.sensorStates,
    (device.sensors ?? []) as any,
  );
  if (!capabilityCheck.valid)
    return {
      accepted: false as const,
      reason: capabilityCheck.reason,
      key: "key" in capabilityCheck ? capabilityCheck.key : undefined,
    };
  for (const [field, value] of [
    ["eventTime", message.eventTime],
    ["masterReceivedAt", message.masterReceivedAt],
  ] as const) {
    if (
      value &&
      new Date(value).getTime() > receivedAt.getTime() + 5 * 60 * 1000
    )
      return {
        accepted: false as const,
        reason: `${field.toUpperCase()}_IN_FUTURE`,
      };
  }

  const crossChannelDuplicate = await DeviceHealthEvent.exists({
    deviceId: message.deviceId,
    $or: [
      { messageId: message.messageId },
      { bootId: message.bootId, sequence: message.sequence },
    ],
  });
  if (crossChannelDuplicate)
    return {
      accepted: false as const,
      reason: "DUPLICATE_DEVICE_MESSAGE_IDENTITY",
    };
  const record = {
    ...message,
    nodeType: device.nodeType,
    siteId: device.siteId,
    buildingId: device.buildingId,
    floorId: device.floorId,
    locationId: device.locationId,
    eventTime: message.eventTime ? new Date(message.eventTime) : null,
    masterReceivedAt: message.masterReceivedAt
      ? new Date(message.masterReceivedAt)
      : null,
    serverReceivedAt: receivedAt,
    ordering: "DELAYED" as const,
  };
  try {
    await Telemetry.create(record);
  } catch (err: any) {
    if (err?.code === 11000) {
      const existingMessage = await Telemetry.exists({
        deviceId: message.deviceId,
        messageId: message.messageId,
      });
      return existingMessage
        ? {
            accepted: true as const,
            duplicate: true as const,
            reason: "DUPLICATE_MESSAGE",
          }
        : { accepted: false as const, reason: "DUPLICATE_DEVICE_SEQUENCE" };
    }
    throw err;
  }

  const fault = hasSensorFault(message.sensorStates);
  const becameCurrent = await advanceCurrentDeviceState(
    message.deviceId,
    message.bootId,
    message.sequence,
    message.uptimeMs,
    {
      latestTelemetry: {
        messageId: message.messageId,
        bootId: message.bootId,
        sequence: message.sequence,
        readings: message.readings,
        sensorStates: message.sensorStates,
        configVersion: message.configVersion,
        eventTime: record.eventTime,
        serverReceivedAt: receivedAt,
      },
      lastSeen: receivedAt,
      status: fault ? "UNHEALTHY" : "ONLINE",
      lastHealthReason: fault
        ? "SENSOR_FAULT_OR_INVALID_READING"
        : "RECENT_VALID_TELEMETRY",
    },
  );
  if (becameCurrent === "CURRENT") {
    await Telemetry.updateOne(
      { deviceId: message.deviceId, messageId: message.messageId },
      { $set: { ordering: "CURRENT" } },
    );
    publishRealtimeEvent(
      "telemetry.updated",
      {
        deviceId: message.deviceId,
        locationId: device.locationId,
        readings: message.readings,
        sensorStates: message.sensorStates,
        sequence: message.sequence,
        eventTime: record.eventTime,
        serverReceivedAt: receivedAt.toISOString(),
        isSimulated: false,
      },
      {
        locationId: device.locationId,
        deviceId: message.deviceId,
        correlationId: message.messageId,
      },
    );
    if (device.status !== "ONLINE" && !fault)
      publishRealtimeEvent(
        "device.online",
        {
          deviceId: message.deviceId,
          status: "ONLINE",
          lastSeen: receivedAt.toISOString(),
        },
        { locationId: device.locationId, deviceId: message.deviceId },
      );
  }
  if (becameCurrent === "DUPLICATE") {
    await Telemetry.deleteOne({
      deviceId: message.deviceId,
      messageId: message.messageId,
    });
    return { accepted: false as const, reason: "DUPLICATE_DEVICE_SEQUENCE" };
  }
  if (becameCurrent === "DELAYED")
    logger.info(
      {
        deviceId: message.deviceId,
        bootId: message.bootId,
        sequence: message.sequence,
      },
      "Delayed telemetry retained without changing current device state",
    );
  return {
    accepted: true as const,
    duplicate: false as const,
    ordering: becameCurrent,
  };
}

export async function ingestHealth(
  message: HealthMessage,
  topic: TopicContext,
) {
  const receivedAt = new Date();
  const validation = await validateRegisteredDevice(message, topic);
  if (!validation.ok)
    return { accepted: false as const, reason: validation.reason };
  if (
    message.masterReceivedAt &&
    new Date(message.masterReceivedAt).getTime() >
      receivedAt.getTime() + 5 * 60 * 1000
  )
    return { accepted: false as const, reason: "MASTER_RECEIVED_AT_IN_FUTURE" };
  const crossChannelDuplicate = await Telemetry.exists({
    deviceId: message.deviceId,
    $or: [
      { messageId: message.messageId },
      { bootId: message.bootId, sequence: message.sequence },
    ],
  });
  if (crossChannelDuplicate)
    return {
      accepted: false as const,
      reason: "DUPLICATE_DEVICE_MESSAGE_IDENTITY",
    };
  const record = {
    ...message,
    masterReceivedAt: message.masterReceivedAt
      ? new Date(message.masterReceivedAt)
      : null,
    serverReceivedAt: receivedAt,
    ordering: "DELAYED" as const,
  };
  try {
    await DeviceHealthEvent.create(record);
  } catch (err: any) {
    if (err?.code === 11000) {
      const existingMessage = await DeviceHealthEvent.exists({
        deviceId: message.deviceId,
        messageId: message.messageId,
      });
      return existingMessage
        ? {
            accepted: true as const,
            duplicate: true as const,
            reason: "DUPLICATE_MESSAGE",
          }
        : { accepted: false as const, reason: "DUPLICATE_DEVICE_SEQUENCE" };
    }
    throw err;
  }
  const sensorFault = Object.values(message.health.sensors ?? {}).some(
    (state) => state === "FAULT" || state === "DEGRADED",
  );
  const connectivityFault =
    message.health.connectivity.espNow === "DISCONNECTED" ||
    message.health.connectivity.mqtt === "DISCONNECTED" ||
    message.health.connectivity.espNow === "DEGRADED" ||
    message.health.connectivity.mqtt === "DEGRADED";
  const unhealthy =
    message.health.overall === "FAULT" ||
    message.health.overall === "DEGRADED" ||
    sensorFault ||
    connectivityFault ||
    message.health.storage === "FAULT" ||
    message.health.storage === "DEGRADED" ||
    message.health.watchdog === "FAULT" ||
    message.health.watchdog === "DEGRADED";
  const becameCurrent = await advanceCurrentDeviceState(
    message.deviceId,
    message.bootId,
    message.sequence,
    message.uptimeMs,
    {
      latestHealth: {
        messageId: message.messageId,
        bootId: message.bootId,
        sequence: message.sequence,
        health: message.health,
        configVersion: message.configVersion,
        serverReceivedAt: receivedAt,
      },
      lastSeen: receivedAt,
      status: unhealthy ? "UNHEALTHY" : "ONLINE",
      lastHealthReason: unhealthy
        ? "DEVICE_REPORTED_DEGRADED_OR_FAULT"
        : "DEVICE_HEALTH_OK",
    },
  );
  if (becameCurrent === "CURRENT") {
    await DeviceHealthEvent.updateOne(
      { deviceId: message.deviceId, messageId: message.messageId },
      { $set: { ordering: "CURRENT" } },
    );
    const device = await Device.findOne({ deviceId: message.deviceId }).lean();
    const status = unhealthy ? "UNHEALTHY" : "ONLINE";
    publishRealtimeEvent(
      "telemetry.updated",
      {
        deviceId: message.deviceId,
        health: message.health,
        status,
        sequence: message.sequence,
        serverReceivedAt: receivedAt.toISOString(),
      },
      {
        locationId: device?.locationId,
        deviceId: message.deviceId,
        correlationId: message.messageId,
      },
    );
    if (device?.status !== "ONLINE" && status === "ONLINE")
      publishRealtimeEvent(
        "device.online",
        {
          deviceId: message.deviceId,
          status,
          lastSeen: receivedAt.toISOString(),
        },
        { locationId: device?.locationId, deviceId: message.deviceId },
      );
  }
  if (becameCurrent === "DUPLICATE") {
    await DeviceHealthEvent.deleteOne({
      deviceId: message.deviceId,
      messageId: message.messageId,
    });
    return { accepted: false as const, reason: "DUPLICATE_DEVICE_SEQUENCE" };
  }
  if (becameCurrent === "DELAYED")
    logger.info(
      {
        deviceId: message.deviceId,
        bootId: message.bootId,
        sequence: message.sequence,
      },
      "Delayed health event retained without changing current device state",
    );
  return {
    accepted: true as const,
    duplicate: false as const,
    ordering: becameCurrent,
  };
}
