import { randomBytes, createHash } from "node:crypto";
import { Device } from "../models/Device";
import { DeviceCredential } from "../models/DeviceCredential";
import { DeviceClaim } from "../models/DeviceClaim";
import { AuditEvent } from "../models/AuditEvent";
import { encryptDeviceKey } from "../crypto/deviceKeyEncryption";
import { AppError } from "../lib/errors";

const MAC_RE = /^MAC:([0-9A-F]{2}:){5}[0-9A-F]{2}$/i;

/**
 * Attach first-generation credentials to an already-discovered physical node.
 * The existing deviceId and MAC capability are preserved. This does not claim,
 * approve, locate, or activate the device.
 */
export async function adoptDiscoveredDevice(
  deviceId: string,
  actorUserId: string,
  reason: string,
  requestId?: string,
) {
  const device = await Device.findOne({ deviceId });
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Discovered device was not found");
  if (device.deviceRole !== "SENSING_NODE" || device.hardwareFamily !== "ESP8266")
    throw new AppError(422, "DEVICE_NOT_ADOPTABLE", "Only discovered ESP8266 sensing nodes can be adopted by this operation");
  if (device.commissioningState !== "UNCLAIMED")
    throw new AppError(409, "DEVICE_NOT_UNCLAIMED", "Only UNCLAIMED devices can be adopted");
  if (await DeviceCredential.exists({ deviceId }))
    throw new AppError(409, "DEVICE_CREDENTIAL_EXISTS", "This device already has a credential; use credential recovery instead");
  if (await DeviceClaim.exists({ deviceId, status: { $in: ["AVAILABLE", "CONSUMED"] } }))
    throw new AppError(409, "DEVICE_CLAIM_EXISTS", "This device already has a claim record");

  const macCapabilities = (device.capabilities || [])
    .filter((v): v is string => typeof v === "string" && MAC_RE.test(v));
  if (macCapabilities.length !== 1)
    throw new AppError(422, "DEVICE_MAC_IDENTITY_INVALID", "Device must have exactly one valid MAC capability before adoption");
  const mac = macCapabilities[0].slice(4);
  const duplicateMac = await Device.findOne({
    deviceId: { $ne: deviceId },
    capabilities: `MAC:${mac}`,
  }).lean();
  if (duplicateMac)
    throw new AppError(409, "DEVICE_MAC_ALREADY_REGISTERED", "This MAC address is already associated with another device");

  const key = randomBytes(32);
  const claimSecret = randomBytes(32).toString("base64url");
  const claimSecretHash = createHash("sha256").update(claimSecret, "utf8").digest("hex");
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  let encryptedDeviceKey: string;
  try {
    encryptedDeviceKey = encryptDeviceKey(key, deviceId, 1);
  } catch (error) {
    key.fill(0);
    throw error;
  }

  let credentialCreated = false;
  let claimCreated = false;
  try {
    // Conditional update prevents two administrators adopting the same node concurrently.
    const locked = await Device.updateOne(
      { _id: device._id, commissioningState: "UNCLAIMED" },
      { $set: { commissioningState: "UNCLAIMED" } },
    );
    if (locked.matchedCount !== 1)
      throw new AppError(409, "DEVICE_STATE_CHANGED", "Device state changed during adoption");

    await DeviceCredential.create({
      deviceId, keyVersion: 1, encryptedDeviceKey,
      algorithm: "HMAC-SHA-256", status: "PENDING",
    });
    credentialCreated = true;
    await DeviceClaim.create({
      deviceId, claimSecretHash, expiresAt, consumedAt: null, status: "AVAILABLE",
    });
    claimCreated = true;
    await AuditEvent.create({
      actorUserId, action: "DISCOVERED_DEVICE_ADOPTED", resourceType: "DEVICE",
      resourceId: deviceId,
      before: { commissioningState: "UNCLAIMED", credential: null },
      after: { commissioningState: "UNCLAIMED", credentialKeyVersion: 1, algorithm: "HMAC-SHA-256", mac },
      reason, requestId: requestId ?? null,
    });
  } catch (error) {
    if (claimCreated) await DeviceClaim.deleteOne({ deviceId, claimSecretHash }).catch(() => undefined);
    if (credentialCreated) await DeviceCredential.deleteOne({ deviceId, keyVersion: 1, status: "PENDING" }).catch(() => undefined);
    key.fill(0);
    throw error;
  }

  const provisioningBundle = {
    format: "campus-guardian-device-provisioning/v1",
    deviceId, deviceKey: key.toString("base64url"), keyVersion: 1,
    algorithm: "HMAC-SHA-256",
  };
  const claimPayload = {
    format: "campus-guardian-device-claim/v1",
    deviceId, claimSecret, expiresAt: expiresAt.toISOString(),
  };
  key.fill(0);
  return { deviceId, mac, provisioningBundle, claimPayload };
}
