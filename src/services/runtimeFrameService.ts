import { Device } from "../models/Device";
import { DeviceCredential } from "../models/DeviceCredential";
import { DeviceRuntimeFrame } from "../models/DeviceRuntimeFrame";
import { Telemetry } from "../models/Telemetry";
import { publishRealtimeEvent } from "../realtime/events";
import { decryptDeviceKey } from "../crypto/deviceKeyEncryption";
import {
  decodeRuntimeFrameBase64Url,
  verifyRuntimeFrameHmac,
} from "../crypto/runtimeFrame";
import { logger } from "../lib/logger";
import { isRuntimeCredentialWithinWindow } from "./credentialPolicy";

export type RuntimeFrameEvent = {
  schemaVersion: 1;
  messageType: "runtime.frame";
  messageId: string;
  deviceId: string;
  masterId: string;
  keyVersion: number;
  frame: string;
};

export async function ingestAuthenticatedRuntimeFrame(
  message: RuntimeFrameEvent,
  topic: { siteId: string; floorId: string; masterId: string },
) {
  const parsed = decodeRuntimeFrameBase64Url(message.frame);
  if (!parsed)
    return { accepted: false as const, reason: "RUNTIME_FRAME_MALFORMED" };
  if (
    message.masterId !== topic.masterId ||
    parsed.deviceId !== message.deviceId ||
    parsed.keyVersion !== message.keyVersion
  ) {
    return {
      accepted: false as const,
      reason: "RUNTIME_FRAME_ENVELOPE_MISMATCH",
    };
  }
  const expectedMessageId = `${parsed.deviceId}-${parsed.bootCounter}-${parsed.sequence}`;
  if (message.messageId !== expectedMessageId)
    return { accepted: false as const, reason: "RUNTIME_MESSAGE_ID_MISMATCH" };

  const [device, master, masterCredential, credential] = await Promise.all([
    Device.findOne({ deviceId: parsed.deviceId }).lean(),
    Device.findOne({
      deviceId: topic.masterId,
      deviceRole: "MASTER",
      commissioningState: "ACTIVE",
      siteId: topic.siteId,
      floorId: topic.floorId,
    })
      .select("deviceId")
      .lean(),
    DeviceCredential.exists({
      deviceId: topic.masterId,
      status: "ACTIVE",
      $or: [
        { acceptUntil: null },
        { acceptUntil: { $exists: false } },
        { acceptUntil: { $gt: new Date() } },
      ],
    }),
    DeviceCredential.findOne({
      deviceId: parsed.deviceId,
      keyVersion: parsed.keyVersion,
      $or: [
        {
          status: "ACTIVE",
          $or: [
            { acceptUntil: null },
            { acceptUntil: { $exists: false } },
            { acceptUntil: { $gt: new Date() } },
          ],
        },
        { status: "ROTATION_PENDING", rotationExpiresAt: { $gt: new Date() } },
      ],
    }).select("+encryptedDeviceKey"),
  ]);
  if (
    !device ||
    device.deviceRole !== "SENSING_NODE" ||
    device.commissioningState !== "ACTIVE"
  )
    return { accepted: false as const, reason: "DEVICE_NOT_ACTIVE" };
  if (
    !master ||
    !masterCredential ||
    device.masterId !== topic.masterId ||
    device.siteId !== topic.siteId ||
    device.floorId !== topic.floorId
  )
    return { accepted: false as const, reason: "MASTER_OR_LOCATION_MISMATCH" };
  if (
    !credential ||
    credential.algorithm !== "HMAC-SHA-256" ||
    !isRuntimeCredentialWithinWindow(credential, new Date())
  )
    return {
      accepted: false as const,
      reason: "DEVICE_CREDENTIAL_INACTIVE_OR_UNSUPPORTED",
    };

  let key: Buffer | undefined;
  try {
    key = decryptDeviceKey(
      credential.encryptedDeviceKey,
      parsed.deviceId,
      credential.keyVersion,
    );
    if (!verifyRuntimeFrameHmac(parsed, key))
      return {
        accepted: false as const,
        reason: "RUNTIME_FRAME_AUTHENTICATION_FAILED",
      };
  } finally {
    key?.fill(0);
  }

  const currentBootCounter = Number((device as any).currentBootCounter ?? 0);
  const currentBootId = (device as any).currentBootId as
    | string
    | null
    | undefined;
  const currentSequence = Number(device.currentSequence ?? -1);
  if (parsed.bootCounter < currentBootCounter)
    return { accepted: false as const, reason: "STALE_BOOT_COUNTER" };
  if (
    parsed.bootCounter === currentBootCounter &&
    currentBootCounter > 0 &&
    currentBootId !== parsed.bootId
  )
    return { accepted: false as const, reason: "BOOT_ID_MISMATCH" };
  if (
    parsed.bootCounter === currentBootCounter &&
    parsed.sequence <= currentSequence
  )
    return {
      accepted: false as const,
      reason: "RUNTIME_SEQUENCE_REPLAYED_OR_OUT_OF_ORDER",
    };

  const receivedAt = new Date();
  try {
    await DeviceRuntimeFrame.create({
      deviceId: parsed.deviceId,
      masterId: topic.masterId,
      keyVersion: parsed.keyVersion,
      bootCounter: parsed.bootCounter,
      bootId: parsed.bootId,
      sequence: parsed.sequence,
      uptimeMs: parsed.uptimeMs,
      packetType: parsed.packetType,
      values: parsed.values,
      frameDigest: parsed.frameDigest,
      serverReceivedAt: receivedAt,
    });
  } catch (error: any) {
    if (error?.code === 11000)
      return { accepted: false as const, reason: "RUNTIME_FRAME_DUPLICATE" };
    throw error;
  }

  // Promote only after HMAC and replay/order checks plus unique frame receipt creation.
  if (credential.status === "ROTATION_PENDING") {
    const promoted = await DeviceCredential.updateOne(
      {
        _id: credential._id,
        status: "ROTATION_PENDING",
        rotationExpiresAt: { $gt: new Date() },
      },
      {
        $set: {
          status: "ACTIVE",
          rotatedAt: new Date(),
          rotationExpiresAt: null,
          acceptUntil: null,
        },
      },
    );
    if (promoted.modifiedCount !== 1) {
      await DeviceRuntimeFrame.deleteOne({
        deviceId: parsed.deviceId,
        frameDigest: parsed.frameDigest,
      });
      return {
        accepted: false as const,
        reason: "CREDENTIAL_ROTATION_STATE_RACE",
      };
    }
    await DeviceCredential.updateMany(
      {
        deviceId: parsed.deviceId,
        status: "ACTIVE",
        keyVersion: { $lt: parsed.keyVersion },
      },
      { $set: { status: "SUPERSEDED", acceptUntil: new Date() } },
    );
  }

  const updateFilter: Record<string, unknown> = {
    deviceId: parsed.deviceId,
    commissioningState: "ACTIVE",
    $or: [
      { currentBootCounter: { $lt: parsed.bootCounter } },
      { currentBootCounter: { $exists: false } },
      { currentBootCounter: null },
      {
        currentBootCounter: parsed.bootCounter,
        currentBootId: parsed.bootId,
        currentSequence: { $lt: parsed.sequence },
      },
      {
        currentBootCounter: parsed.bootCounter,
        currentBootId: parsed.bootId,
        currentSequence: { $exists: false },
      },
    ],
  };
  const latestRuntimeFrame = {
    packetType: parsed.packetType,
    sequence: parsed.sequence,
    bootCounter: parsed.bootCounter,
    receivedAt,
  };
  const updateSet: Record<string, unknown> = {
    currentBootCounter: parsed.bootCounter,
    currentBootId: parsed.bootId,
    currentSequence: parsed.sequence,
    currentUptimeMs: parsed.uptimeMs,
    lastSeen: receivedAt,
    status: "ONLINE",
    lastHealthReason: "RECENT_AUTHENTICATED_RUNTIME_FRAME",
    latestRuntimeFrame,
  };
  // Runtime v1 uses three profile-defined float slots. Only telemetry packets
  // update readings; heartbeat packets update liveness without overwriting data.
  let readings: Record<string, number | boolean | null> | null = null;
  if (parsed.packetType === "telemetry") {
    if (device.nodeType === "ROOM") {
      const [temperatureC, humidityPct, mq135RawAdc] = parsed.values;
      readings = {
        temperatureC: temperatureC >= -0.5 ? temperatureC : null,
        humidityPct: humidityPct >= 0 ? humidityPct : null,
        mq135RawAdc: mq135RawAdc >= 0 ? Math.round(mq135RawAdc) : null,
      };
    } else if (device.nodeType === "WATER") {
      const [flowLitresPerMinute, totalLitres, packedStatus] = parsed.values;
      const packed = Math.max(0, Math.round(packedStatus));
      readings = {
        flowLitresPerMinute: flowLitresPerMinute >= 0 ? flowLitresPerMinute : null,
        totalLitres: totalLitres >= 0 ? totalLitres : null,
        totalPulses: Math.floor(packed / 4),
        floatActive: ((packed % 4) & 2) !== 0,
        lm393Active: ((packed % 4) & 1) !== 0,
      };
    }
    if (readings) {
      updateSet.latestTelemetry = {
        ...readings,
        sequence: parsed.sequence,
        bootId: parsed.bootId,
        bootCounter: parsed.bootCounter,
        serverReceivedAt: receivedAt,
      };
    }
  }
  const updated = await Device.updateOne(updateFilter, { $set: updateSet });
  if (!updated.modifiedCount) {
    await DeviceRuntimeFrame.deleteOne({
      deviceId: parsed.deviceId,
      frameDigest: parsed.frameDigest,
    });
    logger.warn(
      {
        deviceId: parsed.deviceId,
        bootCounter: parsed.bootCounter,
        sequence: parsed.sequence,
      },
      "Authenticated runtime frame lost a replay/order compare-and-set race",
    );
    return {
      accepted: false as const,
      reason: "RUNTIME_REPLAY_OR_CONCURRENT_ORDERING_CONFLICT",
    };
  }
  if (readings) {
    const messageId = `${parsed.deviceId}-${parsed.bootCounter}-${parsed.sequence}`;
    try {
      await Telemetry.create({
        schemaVersion: 1,
        messageType: "telemetry",
        messageId,
        deviceId: parsed.deviceId,
        masterId: topic.masterId,
        nodeType: device.nodeType,
        siteId: device.siteId,
        buildingId: device.buildingId || "UNASSIGNED",
        floorId: device.floorId || topic.floorId,
        locationId: device.locationId || "UNASSIGNED",
        firmwareVersion: device.firmwareVersion || "unknown",
        protocolVersion: "CG-ESP-NOW-HMAC-SHA256-128-V1",
        configVersion: device.configVersion || 0,
        sequence: parsed.sequence,
        bootId: parsed.bootId,
        uptimeMs: parsed.uptimeMs,
        eventTime: null,
        masterReceivedAt: null,
        serverReceivedAt: receivedAt,
        readings,
        sensorStates: {},
        ordering: "CURRENT",
      });
    } catch (error: any) {
      if (error?.code !== 11000) throw error;
    }
    publishRealtimeEvent("telemetry.updated", {
      deviceId: parsed.deviceId,
      nodeType: device.nodeType,
      locationId: device.locationId,
      readings,
      sequence: parsed.sequence,
      serverReceivedAt: receivedAt.toISOString(),
    }, { deviceId: parsed.deviceId, locationId: device.locationId });
  }
  return {
    accepted: true as const,
    packetType: parsed.packetType,
    telemetryUpdated: Boolean(readings),
    bootCounter: parsed.bootCounter,
    sequence: parsed.sequence,
    serverReceivedAt: receivedAt.toISOString(),
  };
}
