import { Router } from "express";
import { z } from "zod";
import {
  authenticate,
  requireRoles,
  requireGlobalAdmin,
} from "../middleware/authenticate";
import { sensorCapabilitySchema } from "../contracts/telemetry";
import {
  provisionDevice,
  provisionDeviceWithExistingId,
} from "../services/deviceProvisioningService";
import { env } from "../config/env";
import { AppError } from "../lib/errors";
import {
  cancelPendingCredentialRotation,
  issueRecoveryProvisioning,
  revokeDeviceCredential,
  rotateDeviceCredential,
} from "../services/deviceCredentialLifecycleService";
import { adoptDiscoveredDevice } from "../services/discoveredDeviceAdoptionService";
import { Device } from "../models/Device";
import { DeviceCredential } from "../models/DeviceCredential";
import { DeviceClaim } from "../models/DeviceClaim";
import { EnrollmentSession } from "../models/EnrollmentSession";
import { AuditEvent } from "../models/AuditEvent";
import { encryptDeviceKey, decryptDeviceKey } from "../crypto/deviceKeyEncryption";
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { Location } from "../models/Location";

export const deviceProvisioningRoutes = Router();
deviceProvisioningRoutes.use(
  authenticate,
  requireRoles("ADMIN"),
  requireGlobalAdmin,
);

const sensorListSchema = z
  .array(sensorCapabilitySchema)
  .max(24)
  .superRefine((sensors, ctx) => {
    const sensorIds = new Set<string>();
    const readingKeys = new Set<string>();
    sensors.forEach((sensor, index) => {
      if (sensorIds.has(sensor.sensorId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "sensorId"],
          message: "sensorId must be unique within a device",
        });
      }
      sensorIds.add(sensor.sensorId);
      sensor.readingKeys.forEach((key) => {
        if (readingKeys.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index, "readingKeys"],
            message: `reading key ${key} is assigned to more than one sensor`,
          });
        }
        readingKeys.add(key);
      });
    });
  });

const provisionInput = z
  .object({
    hardwareFamily: z.enum(["ESP8266", "ESP32", "ESP32_C3"]),
    hardwareModel: z.string().trim().max(100).optional(),
    deviceRole: z.enum(["MASTER", "SENSING_NODE"]),
    nodeType: z.enum(["ROOM", "WATER"]),
    firmwareVersion: z.string().max(40).nullable().optional(),
    protocolVersion: z.string().max(20).nullable().optional(),
    schemaVersion: z.number().int().min(1).default(1),
    sensors: sensorListSchema.default([]),
    capabilities: z.array(z.string().min(1).max(64)).max(32).default([]),
  })
  .strict();

deviceProvisioningRoutes.post("/devices/provision", async (req, res) => {
  if (env.NODE_ENV === "production" && !req.secure) {
    throw new AppError(
      403,
      "HTTPS_REQUIRED",
      "Device provisioning is available only over HTTPS",
    );
  }
  const input = provisionInput.parse(req.body);
  const result = await provisionDevice(
    input,
    req.auth!.userId,
    req.header("x-request-id") ?? undefined,
  );

  // This is a one-time provisioning response for a trusted USB/serial utility,
  // not a normal device API response. Prevent intermediary/browser caching.
  res.setHeader(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, private",
  );
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.status(201).json({
    data: {
      deviceId: result.deviceId,
      claimPayload: result.claimPayload,
      provisioningBundle: result.provisioningBundle,
    },
  });
});

const existingProvisionInput = z
  .object({
    deviceId: z.string().regex(/^CG-PEND-[A-Z0-9]{8,32}$/),
    hardwareFamily: z.enum(["ESP8266", "ESP32", "ESP32_C3"]),
    hardwareModel: z.string().trim().max(100).optional(),
    nodeType: z.enum(["ROOM", "WATER"]),
    firmwareVersion: z.string().max(40).nullable().optional(),
    protocolVersion: z.string().max(20).nullable().optional(),
    schemaVersion: z.number().int().min(1).default(1),
    sensors: sensorListSchema.default([]),
    capabilities: z.array(z.string().min(1).max(64)).max(32).default([]),
  })
  .strict();

deviceProvisioningRoutes.post(
  "/devices/provision-existing",
  async (req, res) => {
    requireHttpsInProduction(req);

    const input = existingProvisionInput.parse(req.body);
    const { deviceId, ...deviceInput } = input;

    const result = await provisionDeviceWithExistingId(
      {
        ...deviceInput,
        deviceRole: "SENSING_NODE",
      },
      deviceId,
      req.auth!.userId,
      req.header("x-request-id") ?? undefined,
    );

    noStore(res);

    res.status(201).json({
      data: {
        deviceId: result.deviceId,
        claimPayload: result.claimPayload,
        provisioningBundle: result.provisioningBundle,
      },
    });
  },
);

const lifecycleInput = z
  .object({ reason: z.string().trim().min(8).max(500) })
  .strict();
function requireHttpsInProduction(req: import("express").Request) {
  if (env.NODE_ENV === "production" && !req.secure)
    throw new AppError(
      403,
      "HTTPS_REQUIRED",
      "Device credential lifecycle operations require HTTPS",
    );
}
function noStore(res: import("express").Response) {
  res.setHeader(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, private",
  );
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
}

deviceProvisioningRoutes.post("/devices/:deviceId/revoke", async (req, res) => {
  requireHttpsInProduction(req);
  const deviceId = z
    .string()
    .min(3)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/)
    .parse(req.params.deviceId);
  const { reason } = lifecycleInput.parse(req.body);
  const result = await revokeDeviceCredential(
    deviceId,
    req.auth!.userId,
    reason,
    req.header("x-request-id") ?? undefined,
  );
  res.json({ data: result });
});

deviceProvisioningRoutes.post(
  "/devices/:deviceId/rotate-credential",
  async (req, res) => {
    requireHttpsInProduction(req);
    const deviceId = z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/)
      .parse(req.params.deviceId);
    const { reason } = lifecycleInput.parse(req.body);
    const result = await rotateDeviceCredential(
      deviceId,
      req.auth!.userId,
      reason,
      req.header("x-request-id") ?? undefined,
    );
    noStore(res);
    res.json({ data: result });
  },
);

deviceProvisioningRoutes.post(
  "/devices/:deviceId/recover-rotation",
  async (req, res) => {
    requireHttpsInProduction(req);
    const deviceId = z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/)
      .parse(req.params.deviceId);
    const { reason } = lifecycleInput.parse(req.body);
    const result = await cancelPendingCredentialRotation(
      deviceId,
      req.auth!.userId,
      reason,
      req.header("x-request-id") ?? undefined,
    );
    res.json({ data: result });
  },
);

deviceProvisioningRoutes.post(
  "/devices/:deviceId/recovery-provisioning",
  async (req, res) => {
    requireHttpsInProduction(req);
    const deviceId = z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/)
      .parse(req.params.deviceId);
    const { reason } = lifecycleInput.parse(req.body);
    const result = await issueRecoveryProvisioning(
      deviceId,
      req.auth!.userId,
      reason,
      req.header("x-request-id") ?? undefined,
    );
    noStore(res);
    res.status(201).json({ data: result });
  },
);




// Recover a deleted registry credential without the original key.
// A fresh key is issued at a higher version, transferred through the nearby
// Master to the node, and activated only after the Master reports the node's
// EEPROM acknowledgement to the app.
deviceProvisioningRoutes.post("/devices/:deviceId/recover-missing-key", async (req, res) => {
  requireHttpsInProduction(req);
  const deviceId = z.string().regex(/^CG-PEND-[A-Z0-9]{8,32}$/).parse(req.params.deviceId);
  const input = z.object({
    hardwareFamily: z.enum(["ESP8266", "ESP32", "ESP32_C3"]),
    hardwareModel: z.string().trim().max(100).optional(),
    nodeType: z.enum(["ROOM", "WATER"]),
    locationId: z.string().trim().min(2).max(64),
    masterId: z.string().trim().min(3).max(64),
  }).strict().parse(req.body);

  const expectedLocationType = input.nodeType === "ROOM" ? "ROOM" : "UTILITY_AREA";
  const location = await Location.findOne({
    locationId: input.locationId,
    type: expectedLocationType,
    status: "ACTIVE",
  }).lean();
  if (!location)
    throw new AppError(422, "RECOVERY_LOCATION_INVALID", "Choose an active location matching the node profile");

  const master = await Device.findOne({
    deviceId: input.masterId,
    deviceRole: "MASTER",
    commissioningState: "ACTIVE",
  }).lean();
  if (!master)
    throw new AppError(409, "RECOVERY_MASTER_NOT_ACTIVE", "The selected Master is not ACTIVE");

  let device = await Device.findOne({ deviceId });
  if (device && (device.deviceRole !== "SENSING_NODE" ||
      device.hardwareFamily !== input.hardwareFamily ||
      !["UNCLAIMED", "RETIRED"].includes(device.commissioningState))) {
    throw new AppError(409, "RECOVERY_DEVICE_STATE_CONFLICT", "Existing device is not eligible for missing-key recovery");
  }

  const latest = await DeviceCredential.findOne({ deviceId }).sort({ keyVersion: -1 }).lean();
  const active = await DeviceCredential.exists({
    deviceId,
    status: { $in: ["ACTIVE", "ROTATION_PENDING"] },
  });
  if (active)
    throw new AppError(409, "RECOVERY_CREDENTIAL_STILL_EXISTS", "A usable credential already exists; use normal enrollment instead");
  const keyVersion = Math.max(2, (latest?.keyVersion ?? 1) + 1);
  if (keyVersion > 0xffffffff)
    throw new AppError(409, "CREDENTIAL_VERSION_EXHAUSTED", "Credential version space exhausted");

  const key = randomBytes(32);
  const claimSecret = randomBytes(32).toString("base64url");
  const claimExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  let createdCredential = false;
  let createdClaim = false;
  let createdDevice = false;
  try {
    const encryptedDeviceKey = encryptDeviceKey(key, deviceId, keyVersion);
    if (!device) {
      device = await Device.create({
        deviceId,
        hardwareFamily: input.hardwareFamily,
        hardwareModel: input.hardwareModel ?? null,
        deviceRole: "SENSING_NODE",
        nodeType: input.nodeType,
        schemaVersion: 1,
        capabilityVersion: 1,
        sensors: [],
        capabilities: [],
        commissioningState: "UNCLAIMED",
        status: "UNKNOWN",
        masterId: input.masterId,
        siteId: location.siteId,
        buildingId: location.buildingId,
        floorId: location.floorId,
        locationId: input.locationId,
      });
      createdDevice = true;
    } else {
      device.nodeType = input.nodeType;
      device.masterId = input.masterId;
      device.siteId = location.siteId;
      device.buildingId = location.buildingId;
      device.floorId = location.floorId;
      device.locationId = input.locationId;
      device.commissioningState = "UNCLAIMED";
      device.status = "UNKNOWN";
      await device.save();
    }

    await DeviceCredential.create({
      deviceId,
      keyVersion,
      encryptedDeviceKey,
      algorithm: "HMAC-SHA-256",
      status: "PENDING",
    });
    createdCredential = true;

    await DeviceClaim.updateMany(
      { deviceId, status: "AVAILABLE" },
      { $set: { status: "REVOKED", consumedAt: new Date() } },
    );
    await DeviceClaim.create({
      deviceId,
      claimSecretHash: createHash("sha256").update(claimSecret, "utf8").digest("hex"),
      expiresAt: claimExpiresAt,
      status: "AVAILABLE",
    });
    createdClaim = true;

    await AuditEvent.create({
      actorUserId: req.auth!.userId,
      action: "DEVICE_MISSING_KEY_RECOVERY_ISSUED",
      resourceType: "DEVICE",
      resourceId: deviceId,
      before: null,
      after: { keyVersion, credentialStatus: "PENDING", masterId: input.masterId, locationId: input.locationId },
      reason: "Admin initiated new-key recovery after backend credential deletion",
      requestId: req.header("x-request-id") ?? null,
    });

    noStore(res);
    res.status(201).json({
      data: {
        deviceId,
        keyVersion,
        claimSecret,
        claimExpiresAt: claimExpiresAt.toISOString(),
        provisioningBundle: {
          format: "campus-guardian-device-provisioning/v1",
          deviceId,
          deviceKey: key.toString("base64url"),
          keyVersion,
          algorithm: "HMAC-SHA-256",
        },
      },
    });
  } catch (error) {
    if (createdClaim) await DeviceClaim.deleteOne({ deviceId, status: "AVAILABLE" }).catch(() => undefined);
    if (createdCredential) await DeviceCredential.deleteOne({ deviceId, keyVersion, status: "PENDING" }).catch(() => undefined);
    if (createdDevice) await Device.deleteOne({ deviceId }).catch(() => undefined);
    throw error;
  } finally {
    key.fill(0);
  }
});

deviceProvisioningRoutes.post("/devices/:deviceId/recover-missing-key/confirm", async (req, res) => {
  requireHttpsInProduction(req);
  const deviceId = z.string().regex(/^CG-PEND-[A-Z0-9]{8,32}$/).parse(req.params.deviceId);
  const input = z.object({ keyVersion: z.number().int().min(2).max(0xffffffff) }).strict().parse(req.body);
  const credential = await DeviceCredential.findOne({
    deviceId,
    keyVersion: input.keyVersion,
    status: "PENDING",
  });
  if (!credential)
    throw new AppError(409, "RECOVERY_CREDENTIAL_NOT_PENDING", "No matching pending recovery credential exists");
  const device = await Device.findOne({ deviceId, deviceRole: "SENSING_NODE", commissioningState: "UNCLAIMED" });
  if (!device)
    throw new AppError(409, "RECOVERY_DEVICE_NOT_READY", "Device registry record is not ready for enrollment");
  const changed = await DeviceCredential.updateOne(
    { _id: credential._id, status: "PENDING" },
    { $set: { status: "ACTIVE" } },
  );
  if (changed.modifiedCount !== 1)
    throw new AppError(409, "RECOVERY_CONFIRM_RACE", "Credential state changed; refresh and retry");
  await AuditEvent.create({
    actorUserId: req.auth!.userId,
    action: "DEVICE_MISSING_KEY_RECOVERY_CONFIRMED",
    resourceType: "DEVICE",
    resourceId: deviceId,
    before: { keyVersion: input.keyVersion, credentialStatus: "PENDING" },
    after: { keyVersion: input.keyVersion, credentialStatus: "ACTIVE" },
    reason: "Master confirmed node EEPROM provisioning acknowledgement",
    requestId: req.header("x-request-id") ?? null,
  });
  res.json({ data: { deviceId, keyVersion: input.keyVersion, credentialStatus: "ACTIVE" } });
});


// Prototype BLE commissioning: create a credential for the fixed, already-running
// ESP32 Master identity. The secret is returned once and must be written to the
// physical Master over the nearby BLE session before the app activates the record.
deviceProvisioningRoutes.post("/masters/provision-existing", async (req, res) => {
  requireHttpsInProduction(req);
  const input = z.object({
    deviceId: z.literal("CG-MASTER-00001"),
    siteId: z.string().min(3).max(64),
    buildingId: z.string().min(3).max(64),
    floorId: z.string().min(3).max(64),
    locationId: z.string().min(3).max(64),
  }).strict().parse(req.body);
  const location = await Location.findOne({ locationId: input.locationId, status: "ACTIVE", type: "UTILITY_AREA" }).lean();
  if (!location || location.siteId !== input.siteId || location.buildingId !== input.buildingId || location.floorId !== input.floorId)
    throw new AppError(422, "MASTER_LOCATION_MISMATCH", "Master utility location does not match the supplied site/building/floor");

  let device = await Device.findOne({ deviceId: input.deviceId });
  if (!device) {
    device = await Device.create({
      deviceId: input.deviceId, hardwareFamily: "ESP32", hardwareModel: "ESP32-DevKit-V1",
      deviceRole: "MASTER", nodeType: "ROOM", firmwareVersion: "0.3.0", protocolVersion: "1",
      schemaVersion: 1, capabilities: ["BLE_COMMISSIONING", "ESP_NOW_GATEWAY", "MQTT_GATEWAY"],
      commissioningState: "UNCLAIMED", status: "UNKNOWN", masterId: null,
      siteId: null, buildingId: null, floorId: null, locationId: null,
    });
  }
  if (device.deviceRole !== "MASTER" || device.hardwareFamily !== "ESP32")
    throw new AppError(409, "MASTER_ID_CONFLICT", "The fixed Master ID is already registered with a different hardware role/family");
  if (device.commissioningState === "ACTIVE") {
    res.json({ data: { deviceId: input.deviceId, alreadyActive: true } });
    return;
  }
  if (!["UNCLAIMED", "CONFIGURING"].includes(device.commissioningState))
    throw new AppError(409, "MASTER_COMMISSIONING_IN_PROGRESS", `Master is ${device.commissioningState}; inspect its current commissioning state`);

  let key: Buffer;
  let createdCredential = false;
  const pending = await DeviceCredential.findOne({ deviceId: input.deviceId, status: "PENDING" }).select("+encryptedDeviceKey");
  if (pending) {
    key = decryptDeviceKey(pending.encryptedDeviceKey, input.deviceId, pending.keyVersion);
  } else {
    if (device.commissioningState === "CONFIGURING" || await DeviceCredential.exists({ deviceId: input.deviceId }))
      throw new AppError(409, "MASTER_CREDENTIAL_ALREADY_EXISTS", "A non-pending Master credential exists; refusing to replace it");
    key = randomBytes(32);
    try {
      const encryptedDeviceKey = encryptDeviceKey(key, input.deviceId, 1);
      await DeviceCredential.create({ deviceId: input.deviceId, keyVersion: 1, encryptedDeviceKey, algorithm: "HMAC-SHA-256", status: "PENDING" });
      createdCredential = true;
      await AuditEvent.create({ actorUserId: req.auth!.userId, action: "MASTER_BLE_PROVISIONING_STARTED", resourceType: "DEVICE", resourceId: input.deviceId, before: { commissioningState: "UNCLAIMED" }, after: { keyVersion: 1, locationId: input.locationId, transport: "BLE" }, reason: "App-led nearby BLE commissioning", requestId: req.header("x-request-id") ?? null });
    } catch (error) {
      if (createdCredential) await DeviceCredential.deleteOne({ deviceId: input.deviceId, keyVersion: 1, status: "PENDING" }).catch(() => undefined);
      key.fill(0); throw error;
    }
  }
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.status(201).json({ data: { deviceId: input.deviceId, commissioningState: device.commissioningState, provisioningBundle: { format: "campus-guardian-device-provisioning/v1", deviceId: input.deviceId, deviceKey: key.toString("base64url"), keyVersion: pending?.keyVersion ?? 1, algorithm: "HMAC-SHA-256" } } });
  key.fill(0);
});


// Expo prototype recovery: restore the original ESP8266 key after its registry
// records were manually deleted. The key is encrypted at rest and never returned.
deviceProvisioningRoutes.post("/devices/:deviceId/restore-original-key", async (req, res) => {
  requireHttpsInProduction(req);
  const deviceId = z.string().regex(/^CG-PEND-[A-Z0-9]{8,32}$/).parse(req.params.deviceId);
  const input = z.object({
    deviceKey: z.string().trim().min(43).max(64),
    keyVersion: z.number().int().min(1).max(255).default(1),
    hardwareFamily: z.enum(["ESP8266", "ESP32", "ESP32_C3"]).optional(),
    hardwareModel: z.string().trim().max(100).optional(),
    nodeType: z.enum(["ROOM", "WATER"]),
  }).strict().parse(req.body);

  const rawKey = /^[0-9a-fA-F]{64}$/.test(input.deviceKey)
    ? Buffer.from(input.deviceKey, "hex")
    : /^[A-Za-z0-9_-]{43}$/.test(input.deviceKey)
      ? Buffer.from(input.deviceKey, "base64url")
      : Buffer.alloc(0);
  if (rawKey.length !== 32) {
    rawKey.fill(0);
    throw new AppError(422, "INVALID_DEVICE_KEY", "Original device key must decode to exactly 32 bytes");
  }

  try {
    // Validate an existing credential before changing any registry state. A bad
    // key must never partially reset the device record.
    let credential = await DeviceCredential.findOne({
      deviceId,
      keyVersion: input.keyVersion,
    }).select("+encryptedDeviceKey");
    if (credential) {
      if (!["PENDING", "ACTIVE"].includes(credential.status)) {
        throw new AppError(409, "DEVICE_CREDENTIAL_NOT_RECOVERABLE", "This credential is revoked or superseded and cannot be reactivated by original-key recovery.");
      }
      const storedKey = decryptDeviceKey(
        credential.encryptedDeviceKey,
        deviceId,
        credential.keyVersion,
      );
      const matches = storedKey.length === rawKey.length && timingSafeEqual(storedKey, rawKey);
      storedKey.fill(0);
      if (!matches)
        throw new AppError(409, "DEVICE_KEY_MISMATCH", "Supplied key does not match the stored credential for this key version");
    }

    let device = await Device.findOne({ deviceId });
    const resolvedHardwareFamily = device?.hardwareFamily ?? input.hardwareFamily;
    if (device && device.deviceRole !== "SENSING_NODE")
      throw new AppError(409, "DEVICE_ID_CONFLICT", "This ID belongs to a non-sensing device");
    if (!resolvedHardwareFamily)
      throw new AppError(422, "HARDWARE_FAMILY_REQUIRED", "Select ESP8266, ESP32 or ESP32-C3 when restoring a missing device record");
    if (device && input.hardwareFamily && device.hardwareFamily !== input.hardwareFamily)
      throw new AppError(409, "HARDWARE_FAMILY_MISMATCH", "Selected hardware family does not match the registered device");
    if (device && !["UNCLAIMED", "RETIRED"].includes(device.commissioningState))
      throw new AppError(409, "DEVICE_STATE_CONFLICT", `Cannot recover original key while device is ${device.commissioningState}`);

    if (!device) {
      device = await Device.create({
        deviceId,
        hardwareFamily: resolvedHardwareFamily,
        hardwareModel: input.hardwareModel ?? (resolvedHardwareFamily === "ESP8266" ? "NodeMCU-ESP8266" : resolvedHardwareFamily === "ESP32" ? "ESP32-DevKit-V1" : "ESP32-C3-SuperMini"),
        deviceRole: "SENSING_NODE",
        nodeType: input.nodeType,
        schemaVersion: 1,
        capabilityVersion: 1,
        sensors: [],
        capabilities: [],
        commissioningState: "UNCLAIMED",
        status: "UNKNOWN",
        masterId: null,
        siteId: null,
        buildingId: null,
        floorId: null,
        locationId: null,
      });
    } else {
      device.nodeType = input.nodeType;
      device.commissioningState = "UNCLAIMED";
      device.status = "UNKNOWN";
      device.masterId = null;
      device.siteId = null;
      device.buildingId = null;
      device.floorId = null;
      device.locationId = null;
      device.lastSeen = null;
      device.latestRuntimeFrame = null;
      device.latestTelemetry = null;
      device.latestHealth = null;
      await device.save();
    }

    if (credential) {
      credential.status = "PENDING";
      credential.revokedAt = null;
      credential.acceptUntil = null;
      credential.rotationExpiresAt = null;
      await credential.save();
    } else {
      const encryptedDeviceKey = encryptDeviceKey(rawKey, deviceId, input.keyVersion);
      credential = await DeviceCredential.create({
        deviceId,
        keyVersion: input.keyVersion,
        encryptedDeviceKey,
        algorithm: "HMAC-SHA-256",
        status: "PENDING",
      });
    }

    const claimSecret = randomBytes(32).toString("base64url");
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    await DeviceClaim.updateMany(
      { deviceId, status: "AVAILABLE" },
      { $set: { status: "REVOKED", consumedAt: now } },
    );
    await DeviceClaim.create({
      deviceId,
      claimSecretHash: createHash("sha256").update(claimSecret, "utf8").digest("hex"),
      expiresAt,
      consumedAt: null,
      status: "AVAILABLE",
    });
    await AuditEvent.create({
      actorUserId: req.auth!.userId,
      action: "DEVICE_ORIGINAL_KEY_RECOVERED",
      resourceType: "DEVICE",
      resourceId: deviceId,
      before: null,
      after: { commissioningState: "UNCLAIMED", keyVersion: input.keyVersion, credentialStatus: "PENDING" },
      reason: "Expo prototype recovery using original physical device key",
      requestId: req.header("x-request-id") ?? null,
    });

    noStore(res);
    res.status(201).json({
      data: {
        deviceId,
        commissioningState: "UNCLAIMED",
        keyVersion: input.keyVersion,
        claimSecret,
        claimExpiresAt: expiresAt.toISOString(),
      },
    });
  } finally {
    rawKey.fill(0);
  }
});

// Reset a sensing node for re-enrollment without deleting its permanent
// identity or encrypted device key. The key is moved back to PENDING so the
// normal HMAC enrollment can prove possession again.
deviceProvisioningRoutes.post("/devices/:deviceId/reset-enrollment", async (req, res) => {
  requireHttpsInProduction(req);
  const deviceId = z.string().regex(/^CG-PEND-[A-Z0-9]{8,32}$/).parse(req.params.deviceId);
  const { reason } = lifecycleInput.parse(req.body);
  const now = new Date();
  const dbSession = await Device.db.startSession();
  let response: any;
  try {
    await dbSession.withTransaction(async () => {
      const device = await Device.findOne({ deviceId }).session(dbSession);
      if (!device) {
        throw new AppError(404, "DEVICE_NOT_FOUND", "Device registration is missing. Use original-key recovery to restore it without changing the physical node key.");
      }
      if (device.deviceRole !== "SENSING_NODE" || !["ESP8266", "ESP32", "ESP32_C3"].includes(device.hardwareFamily)) {
        throw new AppError(409, "DEVICE_RESET_UNSUPPORTED", "Enrollment reset is supported only for registered ESP8266, ESP32 and ESP32-C3 sensing nodes.");
      }
      if (device.commissioningState === "RETIRED" || device.commissioningState === "QUARANTINED") {
        throw new AppError(409, "DEVICE_RESET_BLOCKED", "Retired or quarantined devices require the dedicated recovery process; reset will not reactivate them.");
      }
      const credential = await DeviceCredential.findOne({
        deviceId,
        status: { $in: ["ACTIVE", "PENDING"] },
      }).sort({ keyVersion: -1 }).session(dbSession);
      if (!credential) {
        throw new AppError(409, "DEVICE_CREDENTIAL_MISSING", "No reusable backend credential exists. Enter the original device key to restore it; do not generate a replacement key.");
      }
      const before = {
        commissioningState: device.commissioningState,
        status: device.status,
        masterId: device.masterId,
        locationId: device.locationId,
        keyVersion: credential.keyVersion,
        credentialStatus: credential.status,
      };
      device.commissioningState = "UNCLAIMED";
      device.status = "UNKNOWN";
      device.masterId = null;
      device.siteId = null;
      device.buildingId = null;
      device.floorId = null;
      device.locationId = null;
      device.lastSeen = null;
      device.currentBootId = null;
      device.currentSequence = -1;
      device.currentBootCounter = 0;
      device.currentUptimeMs = 0;
      device.latestRuntimeFrame = null;
      device.latestTelemetry = null;
      device.latestHealth = null;
      device.lastHealthReason = null;
      await device.save({ session: dbSession });

      // Preserve encryptedDeviceKey and keyVersion exactly.
      credential.status = "PENDING";
      credential.acceptUntil = null;
      credential.rotationExpiresAt = null;
      await credential.save({ session: dbSession });
      await DeviceClaim.updateMany(
        { deviceId, status: "AVAILABLE" },
        { $set: { status: "REVOKED", consumedAt: now } },
        { session: dbSession },
      );
      await EnrollmentSession.updateMany(
        { deviceId, status: { $in: ["AUTHENTICATING", "PENDING_APPROVAL", "APPROVED"] } },
        { $set: { status: "CANCELLED", failureCode: "ENROLLMENT_RESET", cleanupAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000) } },
        { session: dbSession },
      );
      await AuditEvent.create([{
        actorUserId: req.auth!.userId,
        action: "DEVICE_ENROLLMENT_RESET",
        resourceType: "DEVICE",
        resourceId: deviceId,
        before,
        after: { commissioningState: "UNCLAIMED", credentialStatus: "PENDING", keyVersion: credential.keyVersion },
        reason,
        requestId: req.header("x-request-id") ?? null,
      }], { session: dbSession });
      response = { deviceId, commissioningState: "UNCLAIMED", credentialStatus: "PENDING", keyVersion: credential.keyVersion, deviceKeyPreserved: true };
    });
  } finally {
    await dbSession.endSession();
  }
  noStore(res);
  res.json({ data: response });
});

// Reissue a one-time claim for an already-provisioned node without changing its
// permanent ID or device key. The claim expires; the device credential does not.
deviceProvisioningRoutes.post("/devices/:deviceId/reissue-claim", async (req, res) => {
  const deviceId = z.string().regex(/^CG-PEND-[A-Z0-9]{8,32}$/).parse(req.params.deviceId);
  z.object({}).strict().parse(req.body ?? {});
  const device = await Device.findOne({ deviceId });
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device was not found");
  if (device.deviceRole !== "SENSING_NODE" || device.commissioningState !== "UNCLAIMED")
    throw new AppError(409, "DEVICE_NOT_CLAIMABLE", "Only an unclaimed sensing node can receive a fresh one-time claim");
  const credential = await DeviceCredential.findOne({ deviceId, status: "PENDING" }).lean();
  if (!credential) throw new AppError(409, "PENDING_CREDENTIAL_REQUIRED", "Node has no pending credential; do not issue a claim without its matching device key");
  const claimSecret = randomBytes(32).toString("base64url");
  const now = new Date(); const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  await DeviceClaim.updateMany({ deviceId, status: "AVAILABLE" }, { $set: { status: "REVOKED", consumedAt: now } });
  await DeviceClaim.create({ deviceId, claimSecretHash: createHash("sha256").update(claimSecret, "utf8").digest("hex"), expiresAt, consumedAt: null, status: "AVAILABLE" });
  await AuditEvent.create({ actorUserId: req.auth!.userId, action: "DEVICE_CLAIM_REISSUED", resourceType: "DEVICE", resourceId: deviceId, before: { commissioningState: device.commissioningState }, after: { expiresAt }, reason: "App-led enrollment claim reissue", requestId: req.header("x-request-id") ?? null });
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.status(201).json({ data: { deviceId, claimSecret, expiresAt: expiresAt.toISOString() } });
});

const adoptionInput = z
  .object({
    reason: z.string().trim().min(8).max(500),
  })
  .strict();

deviceProvisioningRoutes.post(
  "/devices/:deviceId/adopt-discovered",
  async (req, res) => {
    requireHttpsInProduction(req);
    const deviceId = z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/)
      .parse(req.params.deviceId);
    const { reason } = adoptionInput.parse(req.body);
    const result = await adoptDiscoveredDevice(
      deviceId,
      req.auth!.userId,
      reason,
      req.header("x-request-id") ?? undefined,
    );
    noStore(res);
    res.status(201).json({ data: result });
  },
);
