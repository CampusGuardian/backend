import { randomBytes, randomUUID, createHash } from "node:crypto";
import { Device } from "../models/Device";
import { DeviceCredential } from "../models/DeviceCredential";
import { DeviceClaim } from "../models/DeviceClaim";
import { AuditEvent } from "../models/AuditEvent";
import { encryptDeviceKey } from "../crypto/deviceKeyEncryption";
import { AppError } from "../lib/errors";

export interface ProvisionDeviceInput {
  hardwareFamily: "ESP8266" | "ESP32" | "ESP32_C3";
  hardwareModel?: string;
  deviceRole: "MASTER" | "SENSING_NODE";
  nodeType: "ROOM" | "WATER";
  firmwareVersion?: string | null;
  protocolVersion?: string | null;
  schemaVersion: number;
  sensors: unknown[];
  capabilities: string[];
}

export async function provisionDevice(
  input: ProvisionDeviceInput,
  actorUserId: string,
  requestId?: string,
) {
  if (input.deviceRole === "MASTER" && input.nodeType !== "ROOM") {
    throw new AppError(
      422,
      "INVALID_MASTER_NODE_TYPE",
      "Master devices use the internal ROOM registry type",
    );
  }

  // Fail before writing any records if the server cannot encrypt the credential.
  const deviceKey = randomBytes(32);
  const deviceId = `CG-${randomUUID().replace(/-/g, "").toUpperCase()}`;
  let encryptedDeviceKey: string;
  try {
    encryptedDeviceKey = encryptDeviceKey(deviceKey, deviceId, 1);
  } catch (error) {
    deviceKey.fill(0);
    throw error;
  }
  const claimSecret = randomBytes(32).toString("base64url");
  const claimSecretHash = createHash("sha256")
    .update(claimSecret, "utf8")
    .digest("hex");
  const claimExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

  let createdDevice = false;
  let createdCredential = false;
  let createdClaim = false;
  try {
    await Device.create({
      deviceId,
      hardwareFamily: input.hardwareFamily,
      hardwareModel: input.hardwareModel,
      deviceRole: input.deviceRole,
      nodeType: input.nodeType,
      firmwareVersion: input.firmwareVersion ?? null,
      protocolVersion: input.protocolVersion ?? null,
      schemaVersion: input.schemaVersion,
      sensors: input.sensors,
      capabilities: input.capabilities,
      commissioningState: "UNCLAIMED",
      status: "UNKNOWN",
      masterId: null,
      siteId: null,
      buildingId: null,
      floorId: null,
      locationId: null,
    });
    createdDevice = true;

    await DeviceCredential.create({
      deviceId,
      keyVersion: 1,
      encryptedDeviceKey,
      algorithm: "HMAC-SHA-256",
      status: "PENDING",
    });
    createdCredential = true;

    await DeviceClaim.create({
      deviceId,
      claimSecretHash,
      expiresAt: claimExpiresAt,
      status: "AVAILABLE",
    });
    createdClaim = true;

    await AuditEvent.create({
      actorUserId,
      action: "DEVICE_PROVISIONED",
      resourceType: "DEVICE",
      resourceId: deviceId,
      before: null,
      after: {
        deviceId,
        hardwareFamily: input.hardwareFamily,
        hardwareModel: input.hardwareModel ?? null,
        deviceRole: input.deviceRole,
        nodeType: input.nodeType,
        credentialKeyVersion: 1,
        credentialAlgorithm: "HMAC-SHA-256",
        claimExpiresAt,
      },
      reason: null,
      requestId: requestId ?? null,
    });
  } catch (error) {
    deviceKey.fill(0);
    // Best-effort compensation keeps a partial provisioning attempt from appearing usable.
    if (createdClaim)
      await DeviceClaim.deleteOne({ deviceId }).catch(() => undefined);
    if (createdCredential)
      await DeviceCredential.deleteOne({ deviceId }).catch(() => undefined);
    if (createdDevice)
      await Device.deleteOne({ deviceId }).catch(() => undefined);
    throw error;
  }

  const provisioningBundle = {
    format: "campus-guardian-device-provisioning/v1",
    deviceId,
    deviceKey: deviceKey.toString("base64url"),
    keyVersion: 1,
    algorithm: "HMAC-SHA-256",
  };
  const claimPayload = {
    format: "campus-guardian-device-claim/v1",
    deviceId,
    claimSecret,
    expiresAt: claimExpiresAt.toISOString(),
  };

  // Do not log, persist, or return the private key through ordinary device APIs.
  deviceKey.fill(0);
  return { deviceId, claimPayload, provisioningBundle, claimExpiresAt };
}


export async function provisionDeviceWithExistingId(
  input: ProvisionDeviceInput,
  deviceId: string,
  actorUserId: string,
  requestId?: string,
) {
  if (input.deviceRole !== "SENSING_NODE") {
    throw new AppError(
      422,
      "INVALID_EXISTING_ID_DEVICE_TYPE",
      "Existing firmware-generated IDs can only be provisioned as sensing nodes",
    );
  }

  if (!/^CG-PEND-[A-Z0-9]{8,32}$/.test(deviceId)) {
    throw new AppError(
      422,
      "INVALID_PENDING_DEVICE_ID",
      "Device ID is not a valid firmware-generated pending ID",
    );
  }

  // Reject any existing device or orphaned credential/claim.
  const [existingDevice, existingCredential, existingClaim] =
    await Promise.all([
      Device.findOne({ deviceId }).lean(),
      DeviceCredential.findOne({ deviceId }).lean(),
      DeviceClaim.findOne({ deviceId }).lean(),
    ]);

  if (existingDevice || existingCredential || existingClaim) {
    throw new AppError(
      409,
      "DEVICE_ID_ALREADY_EXISTS",
      "This device identity is already registered or reserved",
    );
  }

  const deviceKey = randomBytes(32);
  const keyVersion = 1;

  let encryptedDeviceKey: string;

  try {
    encryptedDeviceKey = encryptDeviceKey(
      deviceKey,
      deviceId,
      keyVersion,
    );
  } catch (error) {
    deviceKey.fill(0);
    throw error;
  }

  const claimSecret = randomBytes(32).toString("base64url");
  const claimSecretHash = createHash("sha256")
    .update(claimSecret, "utf8")
    .digest("hex");

  const claimExpiresAt = new Date(
    Date.now() + 24 * 60 * 60 * 1000,
  );

  let createdDevice = false;
  let createdCredential = false;
  let createdClaim = false;

  try {
    await Device.create({
      deviceId,
      hardwareFamily: input.hardwareFamily,
      hardwareModel: input.hardwareModel ?? (input.hardwareFamily === "ESP8266" ? "NodeMCU-ESP8266" : input.hardwareFamily === "ESP32" ? "ESP32-DevKit-V1" : "ESP32-C3-SuperMini"),
      deviceRole: "SENSING_NODE",
      nodeType: input.nodeType,
      firmwareVersion: input.firmwareVersion ?? null,
      protocolVersion: input.protocolVersion ?? null,
      schemaVersion: input.schemaVersion,
      sensors: input.sensors,
      capabilities: input.capabilities,
      commissioningState: "UNCLAIMED",
      status: "UNKNOWN",
      masterId: null,
      siteId: null,
      buildingId: null,
      floorId: null,
      locationId: null,
    });
    createdDevice = true;

    await DeviceCredential.create({
      deviceId,
      keyVersion,
      encryptedDeviceKey,
      algorithm: "HMAC-SHA-256",
      status: "PENDING",
    });
    createdCredential = true;

    await DeviceClaim.create({
      deviceId,
      claimSecretHash,
      expiresAt: claimExpiresAt,
      status: "AVAILABLE",
    });
    createdClaim = true;

    await AuditEvent.create({
      actorUserId,
      action: "DEVICE_PROVISIONED",
      resourceType: "DEVICE",
      resourceId: deviceId,
      before: null,
      after: {
        deviceId,
        hardwareFamily: input.hardwareFamily,
        hardwareModel: input.hardwareModel ?? (input.hardwareFamily === "ESP8266" ? "NodeMCU-ESP8266" : input.hardwareFamily === "ESP32" ? "ESP32-DevKit-V1" : "ESP32-C3-SuperMini"),
        deviceRole: "SENSING_NODE",
        nodeType: input.nodeType,
        credentialKeyVersion: keyVersion,
        credentialAlgorithm: "HMAC-SHA-256",
        claimExpiresAt,
        identitySource: "FIRMWARE_PENDING_ID",
      },
      reason: null,
      requestId: requestId ?? null,
    });
  } catch (error) {
    deviceKey.fill(0);

    if (createdClaim) {
      await DeviceClaim.deleteOne({ deviceId }).catch(() => undefined);
    }
    if (createdCredential) {
      await DeviceCredential.deleteOne({ deviceId }).catch(() => undefined);
    }
    if (createdDevice) {
      await Device.deleteOne({ deviceId }).catch(() => undefined);
    }

    if ((error as { code?: number }).code === 11000) {
      throw new AppError(
        409,
        "DEVICE_ID_ALREADY_EXISTS",
        "This device identity already exists",
      );
    }

    throw error;
  }

  const provisioningBundle = {
    format: "campus-guardian-device-provisioning/v1",
    deviceId,
    deviceKey: deviceKey.toString("base64url"),
    keyVersion,
    algorithm: "HMAC-SHA-256",
  };

  const claimPayload = {
    format: "campus-guardian-device-claim/v1",
    deviceId,
    claimSecret,
    expiresAt: claimExpiresAt.toISOString(),
  };

  deviceKey.fill(0);

  return {
    deviceId,
    claimPayload,
    provisioningBundle,
    claimExpiresAt,
  };
}
