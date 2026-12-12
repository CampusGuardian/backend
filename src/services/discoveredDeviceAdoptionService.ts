import { randomBytes, createHash } from "node:crypto";
import { Device } from "../models/Device";
import { DeviceCredential } from "../models/DeviceCredential";
import { DeviceClaim } from "../models/DeviceClaim";
import { AuditEvent } from "../models/AuditEvent";
import { encryptDeviceKey } from "../crypto/deviceKeyEncryption";
import { AppError } from "../lib/errors";

const MAC_RE = /^MAC:([0-9A-F]{2}:){5}[0-9A-F]{2}$/i;
const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Attach first-generation credentials to an already-discovered sensing node.
 * Supports ESP8266, ESP32 and ESP32_C3 sensing hardware while preserving the
 * discovered deviceId, exact MAC, Master association and runtime status.
 * The operation is transactional: credential, claim and audit record either
 * commit together or not at all. It does not claim or activate the device.
 */
export async function adoptDiscoveredDevice(
  deviceId: string,
  actorUserId: string,
  reason: string,
  requestId?: string,
) {
  if (!/^CG-PEND-[A-Z0-9]{8,32}$/.test(deviceId)) {
    throw new AppError(422, "INVALID_PENDING_DEVICE_ID", "Device ID is not a valid firmware-generated pending ID");
  }

  const key = randomBytes(32);
  const claimSecret = randomBytes(32).toString("base64url");
  const claimSecretHash = createHash("sha256").update(claimSecret, "utf8").digest("hex");
  const expiresAt = new Date(Date.now() + CLAIM_TTL_MS);
  const keyVersion = 1;
  let encryptedDeviceKey: string;

  try {
    encryptedDeviceKey = encryptDeviceKey(key, deviceId, keyVersion);
  } catch (error) {
    key.fill(0);
    throw error;
  }

  const session = await Device.db.startSession();
  let mac = "";
  try {
    await session.withTransaction(async () => {
      const device = await Device.findOne({ deviceId }).session(session);
      if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Discovered device was not found");
      const supportedHardware = ["ESP8266", "ESP32", "ESP32_C3"];
      if (!supportedHardware.includes(device.hardwareFamily) || device.deviceRole !== "SENSING_NODE") {
        throw new AppError(422, "DEVICE_NOT_ADOPTABLE", "Only discovered ESP8266, ESP32 or ESP32-C3 sensing nodes can be adopted");
      }
      if (device.nodeType !== "ROOM" && device.nodeType !== "WATER") {
        throw new AppError(422, "DEVICE_NODE_TYPE_MISMATCH", "Only ROOM or WATER sensing profiles can be adopted");
      }
      if (!device.masterId) {
        throw new AppError(409, "DEVICE_MASTER_NOT_ASSOCIATED", "Discovered node must be associated with a Master before adoption");
      }
      if (device.commissioningState !== "UNCLAIMED") {
        throw new AppError(409, "DEVICE_NOT_UNCLAIMED", "Only UNCLAIMED devices can be adopted");
      }

      const [existingCredential, existingClaim] = await Promise.all([
        DeviceCredential.findOne({ deviceId }).session(session).lean(),
        DeviceClaim.findOne({ deviceId, status: { $in: ["AVAILABLE", "CONSUMED"] } }).session(session).lean(),
      ]);
      if (existingCredential) throw new AppError(409, "DEVICE_CREDENTIAL_EXISTS", "This device already has a credential; use credential recovery instead");
      if (existingClaim) throw new AppError(409, "DEVICE_CLAIM_EXISTS", "This device already has an active or consumed claim record");

      const macCapabilities = (device.capabilities || [])
        .filter((value): value is string => typeof value === "string" && MAC_RE.test(value));
      if (macCapabilities.length !== 1) {
        throw new AppError(422, "DEVICE_MAC_IDENTITY_INVALID", "Device must have exactly one valid MAC capability before adoption");
      }
      mac = macCapabilities[0].slice(4).toUpperCase();

      const duplicateMac = await Device.findOne({
        _id: { $ne: device._id },
        capabilities: `MAC:${mac}`,
      }).session(session).lean();
      if (duplicateMac) throw new AppError(409, "DEVICE_MAC_ALREADY_REGISTERED", "This MAC address is already associated with another device");

      // Force a conditional write to the discovered row. This makes concurrent
      // adoption attempts contend on the same document inside the transaction.
      const guard = await Device.updateOne(
        {
          _id: device._id,
          commissioningState: "UNCLAIMED",
          hardwareFamily: { $in: ["ESP8266", "ESP32", "ESP32_C3"] },
          deviceRole: "SENSING_NODE",
          nodeType: device.nodeType,
          masterId: device.masterId,
          capabilities: `MAC:${mac}`,
        },
        { $set: { updatedAt: new Date() } },
        { session },
      );
      if (guard.matchedCount !== 1) throw new AppError(409, "DEVICE_STATE_CHANGED", "Discovered device changed during adoption; retry after reloading it");

      await DeviceCredential.create([{
        deviceId,
        keyVersion,
        encryptedDeviceKey,
        algorithm: "HMAC-SHA-256",
        status: "PENDING",
      }], { session });

      await DeviceClaim.create([{
        deviceId,
        claimSecretHash,
        expiresAt,
        consumedAt: null,
        status: "AVAILABLE",
      }], { session });

      await AuditEvent.create([{
        actorUserId,
        action: "DISCOVERED_DEVICE_ADOPTED",
        resourceType: "DEVICE",
        resourceId: deviceId,
        before: { commissioningState: "UNCLAIMED", credential: null },
        after: {
          commissioningState: "UNCLAIMED",
          credentialKeyVersion: keyVersion,
          algorithm: "HMAC-SHA-256",
          mac,
          masterId: device.masterId,
          nodeType: device.nodeType,
        },
        reason,
        requestId: requestId ?? null,
      }], { session });
    });
  } catch (error: any) {
    key.fill(0);
    if (error?.code === 11000) {
      throw new AppError(409, "DEVICE_ADOPTION_CONFLICT", "A credential or claim was created concurrently for this device; inspect its lifecycle records before retrying");
    }
    throw error;
  } finally {
    await session.endSession();
  }

  const provisioningBundle = {
    format: "campus-guardian-device-provisioning/v1",
    deviceId,
    deviceKey: key.toString("base64url"),
    keyVersion,
    algorithm: "HMAC-SHA-256",
  };
  const claimPayload = {
    format: "campus-guardian-device-claim/v1",
    deviceId,
    claimSecret,
    expiresAt: expiresAt.toISOString(),
  };
  key.fill(0);
  return { deviceId, mac, provisioningBundle, claimPayload };
}
