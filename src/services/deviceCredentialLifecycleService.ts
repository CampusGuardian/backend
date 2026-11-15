import { createHash, randomBytes } from "node:crypto";
import { Device } from "../models/Device";
import { DeviceCredential } from "../models/DeviceCredential";
import { DeviceClaim } from "../models/DeviceClaim";
import { EnrollmentSession } from "../models/EnrollmentSession";
import { MasterBrokerCredential } from "../models/MasterBrokerCredential";
import { AuditEvent } from "../models/AuditEvent";
import { encryptDeviceKey } from "../crypto/deviceKeyEncryption";
import { AppError } from "../lib/errors";
import { logger } from "../lib/logger";
import { publishMasterQuarantineSnapshot } from "./mqttService";
import { isRotationCancellationAllowed } from "./credentialPolicy";

const ROTATION_OVERLAP_MS = 15 * 60 * 1000;
const RECOVERY_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

function makeProvisioningBundle(
  deviceId: string,
  key: Buffer,
  keyVersion: number,
) {
  return {
    format: "campus-guardian-device-provisioning/v1",
    deviceId,
    deviceKey: key.toString("base64url"),
    keyVersion,
    algorithm: "HMAC-SHA-256",
  };
}

export async function rotateDeviceCredential(
  deviceId: string,
  actorUserId: string,
  reason: string,
  requestId?: string,
) {
  const device = await Device.findOne({ deviceId });
  if (!device)
    throw new AppError(404, "DEVICE_NOT_FOUND", "Device was not found");
  if (device.commissioningState !== "ACTIVE") {
    throw new AppError(
      409,
      "DEVICE_NOT_ROTATABLE",
      "Credential rotation is allowed only for ACTIVE sensing nodes; use recovery enrollment for quarantined devices",
    );
  }
  if (device.deviceRole !== "SENSING_NODE") {
    throw new AppError(
      409,
      "MASTER_DEVICE_KEY_ROTATION_UNSUPPORTED",
      "Master firmware key rotation is not implemented in this patch; rotate its independent MQTT broker credential using the Patch 2G endpoint",
    );
  }
  const current = await DeviceCredential.findOne({
    deviceId,
    status: "ACTIVE",
    $or: [
      { acceptUntil: null },
      { acceptUntil: { $exists: false } },
      { acceptUntil: { $gt: new Date() } },
    ],
  }).lean();
  if (!current)
    throw new AppError(
      409,
      "ACTIVE_DEVICE_CREDENTIAL_NOT_FOUND",
      "Device has no active credential to rotate",
    );
  if (await DeviceCredential.exists({ deviceId, status: "ROTATION_PENDING" })) {
    throw new AppError(
      409,
      "CREDENTIAL_ROTATION_ALREADY_PENDING",
      "Complete or recover the existing credential rotation first",
    );
  }
  const latest = await DeviceCredential.findOne({ deviceId })
    .sort({ keyVersion: -1 })
    .lean();
  const nextVersion = (latest?.keyVersion ?? current.keyVersion) + 1;
  if (!Number.isSafeInteger(nextVersion) || nextVersion > 0xffffffff)
    throw new AppError(
      409,
      "CREDENTIAL_VERSION_EXHAUSTED",
      "No further credential versions are available",
    );

  const key = randomBytes(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ROTATION_OVERLAP_MS);
  let staged: any;
  try {
    const encryptedDeviceKey = encryptDeviceKey(key, deviceId, nextVersion);
    staged = await DeviceCredential.create({
      deviceId,
      keyVersion: nextVersion,
      encryptedDeviceKey,
      algorithm: "HMAC-SHA-256",
      status: "ROTATION_PENDING",
      rotationExpiresAt: expiresAt,
    });
    const oldUpdated = await DeviceCredential.updateOne(
      { _id: current._id, status: "ACTIVE", keyVersion: current.keyVersion },
      { $set: { acceptUntil: expiresAt } },
    );
    if (oldUpdated.modifiedCount !== 1)
      throw new AppError(
        409,
        "CREDENTIAL_ROTATION_RACE",
        "Current credential changed while rotation was staged",
      );
    await AuditEvent.create({
      actorUserId,
      action: "DEVICE_CREDENTIAL_ROTATION_STAGED",
      resourceType: "DEVICE",
      resourceId: deviceId,
      before: { keyVersion: current.keyVersion, status: current.status },
      after: {
        keyVersion: nextVersion,
        status: "ROTATION_PENDING",
        overlapExpiresAt: expiresAt,
      },
      reason,
      requestId: requestId ?? null,
    });
  } catch (error: any) {
    if (staged?._id)
      await DeviceCredential.deleteOne({
        _id: staged._id,
        status: "ROTATION_PENDING",
      }).catch(() => undefined);
    await DeviceCredential.updateOne(
      { _id: current._id, status: "ACTIVE", keyVersion: current.keyVersion },
      { $set: { acceptUntil: current.acceptUntil ?? null } },
    ).catch(() => undefined);
    key.fill(0);
    throw error;
  }
  const bundle = makeProvisioningBundle(deviceId, key, nextVersion);
  key.fill(0);
  return {
    deviceId,
    keyVersion: nextVersion,
    previousKeyVersion: current.keyVersion,
    overlapExpiresAt: expiresAt.toISOString(),
    provisioningBundle: bundle,
    instruction:
      "Write this bundle to the physical node using the controlled USB provisioning utility before overlapExpiresAt. The new key is shown once.",
  };
}

export async function revokeDeviceCredential(
  deviceId: string,
  actorUserId: string,
  reason: string,
  requestId?: string,
) {
  const device = await Device.findOne({ deviceId });
  if (!device)
    throw new AppError(404, "DEVICE_NOT_FOUND", "Device was not found");
  if (device.commissioningState === "RETIRED") {
    throw new AppError(
      409,
      "DEVICE_ALREADY_DISABLED",
      "Retired devices cannot be credential-revoked through the active lifecycle endpoint",
    );
  }
  const now = new Date();
  const credentials = await DeviceCredential.find({
    deviceId,
    status: { $in: ["PENDING", "ACTIVE", "ROTATION_PENDING"] },
  })
    .select("keyVersion status")
    .lean();
  if (!credentials.length)
    throw new AppError(
      404,
      "DEVICE_CREDENTIAL_NOT_FOUND",
      "No revocable device credentials were found",
    );

  // Quarantine first. Runtime ingestion's final compare-and-set also requires ACTIVE state,
  // so an in-flight frame cannot restore ONLINE after this point.
  const before = {
    commissioningState: device.commissioningState,
    status: device.status,
    masterId: device.masterId,
  };
  device.commissioningState = "QUARANTINED";
  device.status = "DISABLED";
  device.latestRuntimeFrame = null;
  device.latestTelemetry = null;
  device.latestHealth = null;
  await device.save();

  const result = await DeviceCredential.updateMany(
    { deviceId, status: { $in: ["PENDING", "ACTIVE", "ROTATION_PENDING"] } },
    {
      $set: {
        status: "REVOKED",
        revokedAt: now,
        acceptUntil: now,
        rotationExpiresAt: now,
      },
    },
  );
  if (result.modifiedCount !== credentials.length) {
    await AuditEvent.create({
      actorUserId,
      action: "DEVICE_QUARANTINED_CREDENTIAL_REVOCATION_PARTIAL",
      resourceType: "DEVICE",
      resourceId: deviceId,
      before,
      after: {
        commissioningState: "QUARANTINED",
        expectedCredentialCount: credentials.length,
        revokedCredentialCount: result.modifiedCount,
      },
      reason,
      requestId: requestId ?? null,
    });
    throw new AppError(
      409,
      "CREDENTIAL_REVOCATION_RACE",
      "Device is quarantined, but credential revocation raced with another operation; inspect all credential versions before recovery",
    );
  }
  await EnrollmentSession.updateMany(
    {
      deviceId,
      status: { $in: ["AUTHENTICATING", "PENDING_APPROVAL", "APPROVED"] },
    },
    {
      $set: {
        status: "CANCELLED",
        failureCode: "DEVICE_CREDENTIAL_REVOKED",
        cleanupAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      },
    },
  );
  await DeviceClaim.updateMany(
    { deviceId, status: "AVAILABLE" },
    { $set: { status: "REVOKED" } },
  );
  await AuditEvent.create({
    actorUserId,
    action: "DEVICE_CREDENTIALS_REVOKED_AND_QUARANTINED",
    resourceType: "DEVICE",
    resourceId: deviceId,
    before,
    after: {
      commissioningState: "QUARANTINED",
      status: "DISABLED",
      revokedKeyVersions: credentials.map((c) => c.keyVersion),
    },
    reason,
    requestId: requestId ?? null,
  });

  // A compromised Master invalidates the broker identity and all children assigned to it.
  if (device.deviceRole === "MASTER") {
    const brokerRevoked = await MasterBrokerCredential.updateMany(
      { masterId: deviceId, status: "ACTIVE" },
      { $set: { status: "REVOKED", revokedAt: now } },
    );
    if (brokerRevoked.modifiedCount)
      await AuditEvent.create({
        actorUserId,
        action: "MASTER_BROKER_CREDENTIALS_REVOKED_WITH_DEVICE",
        resourceType: "MASTER",
        resourceId: deviceId,
        before: { activeCredentialCount: brokerRevoked.modifiedCount },
        after: { status: "REVOKED" },
        reason,
        requestId: requestId ?? null,
      });
    const children = await Device.find({
      masterId: deviceId,
      commissioningState: "ACTIVE",
    })
      .select("deviceId commissioningState status")
      .lean();
    await Device.updateMany(
      {
        masterId: deviceId,
        commissioningState: { $nin: ["RETIRED", "QUARANTINED"] },
      },
      {
        $set: {
          commissioningState: "QUARANTINED",
          status: "DISABLED",
          latestRuntimeFrame: null,
          latestTelemetry: null,
          latestHealth: null,
        },
      },
    );
    const childIds = children.map((child) => child.deviceId);
    if (childIds.length)
      await EnrollmentSession.updateMany(
        {
          deviceId: { $in: childIds },
          status: { $in: ["AUTHENTICATING", "PENDING_APPROVAL", "APPROVED"] },
        },
        {
          $set: {
            status: "CANCELLED",
            failureCode: "ASSIGNED_MASTER_REVOKED",
            cleanupAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
          },
        },
      );
    for (const child of children) {
      await AuditEvent.create({
        actorUserId,
        action: "DEVICE_QUARANTINED_BY_MASTER_REVOCATION",
        resourceType: "DEVICE",
        resourceId: child.deviceId,
        before: {
          commissioningState: child.commissioningState,
          status: child.status,
        },
        after: { commissioningState: "QUARANTINED", status: "DISABLED" },
        reason: `Assigned Master ${deviceId} credential revoked`,
        requestId: requestId ?? null,
      });
    }
  }
  let masterNotification:
    | "PUBLISHED"
    | "PENDING_RECONCILIATION"
    | "NOT_APPLICABLE" = "NOT_APPLICABLE";
  if (device.masterId) {
    try {
      await publishMasterQuarantineSnapshot(device.masterId);
      masterNotification = "PUBLISHED";
    } catch (error) {
      masterNotification = "PENDING_RECONCILIATION";
      logger.error(
        { error, deviceId, masterId: device.masterId },
        "Master quarantine snapshot publication failed; backend rejection remains authoritative",
      );
    }
  }
  return {
    deviceId,
    status: "REVOKED",
    commissioningState: "QUARANTINED",
    revokedKeyVersions: credentials.map((c) => c.keyVersion),
    masterNotification,
  };
}

export async function issueRecoveryProvisioning(
  deviceId: string,
  actorUserId: string,
  reason: string,
  requestId?: string,
) {
  const device = await Device.findOne({ deviceId });
  if (!device)
    throw new AppError(404, "DEVICE_NOT_FOUND", "Device was not found");
  if (device.commissioningState !== "QUARANTINED")
    throw new AppError(
      409,
      "DEVICE_NOT_QUARANTINED",
      "Recovery provisioning is available only for quarantined devices",
    );
  if (device.deviceRole !== "SENSING_NODE")
    throw new AppError(
      409,
      "MASTER_RECOVERY_REQUIRES_REPLACEMENT",
      "A quarantined Master must be replaced or handled through a separate site recovery procedure",
    );
  const latest = await DeviceCredential.findOne({ deviceId })
    .sort({ keyVersion: -1 })
    .lean();
  const nextVersion = (latest?.keyVersion ?? 0) + 1;
  if (nextVersion > 0xffffffff)
    throw new AppError(
      409,
      "CREDENTIAL_VERSION_EXHAUSTED",
      "No further credential versions are available",
    );
  const key = randomBytes(32);
  const claimSecret = randomBytes(32).toString("base64url");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + RECOVERY_CLAIM_TTL_MS);
  const claimSecretHash = createHash("sha256")
    .update(claimSecret, "utf8")
    .digest("hex");
  let encryptedRecoveryKey: string;
  try {
    encryptedRecoveryKey = encryptDeviceKey(key, deviceId, nextVersion);
  } catch (error) {
    key.fill(0);
    throw error;
  }
  let credential: any;
  let claim: any;
  try {
    const oldCredentials = await DeviceCredential.updateMany(
      { deviceId, status: { $in: ["PENDING", "ACTIVE", "ROTATION_PENDING"] } },
      {
        $set: {
          status: "REVOKED",
          revokedAt: now,
          acceptUntil: now,
          rotationExpiresAt: now,
        },
      },
    );
    if (oldCredentials.modifiedCount)
      await AuditEvent.create({
        actorUserId,
        action: "DEVICE_OLD_CREDENTIALS_REVOKED_FOR_RECOVERY",
        resourceType: "DEVICE",
        resourceId: deviceId,
        before: {
          activeOrPendingCredentialCount: oldCredentials.modifiedCount,
        },
        after: { status: "REVOKED" },
        reason,
        requestId: requestId ?? null,
      });
    credential = await DeviceCredential.create({
      deviceId,
      keyVersion: nextVersion,
      encryptedDeviceKey: encryptedRecoveryKey,
      algorithm: "HMAC-SHA-256",
      status: "PENDING",
    });
    await DeviceClaim.updateMany(
      { deviceId, status: "AVAILABLE" },
      { $set: { status: "REVOKED" } },
    );
    claim = await DeviceClaim.create({
      deviceId,
      claimSecretHash,
      expiresAt,
      status: "AVAILABLE",
    });
    const reset = await Device.updateOne(
      { _id: device._id, commissioningState: "QUARANTINED" },
      {
        $set: {
          commissioningState: "UNCLAIMED",
          status: "UNKNOWN",
          masterId: null,
          siteId: null,
          buildingId: null,
          floorId: null,
          locationId: null,
          latestRuntimeFrame: null,
          latestTelemetry: null,
          latestHealth: null,
        },
      },
    );
    if (reset.modifiedCount !== 1)
      throw new AppError(
        409,
        "DEVICE_RECOVERY_STATE_RACE",
        "Device state changed during recovery provisioning",
      );
    await AuditEvent.create({
      actorUserId,
      action: "DEVICE_RECOVERY_PROVISIONING_ISSUED",
      resourceType: "DEVICE",
      resourceId: deviceId,
      before: { commissioningState: "QUARANTINED" },
      after: {
        commissioningState: "UNCLAIMED",
        keyVersion: nextVersion,
        claimExpiresAt: expiresAt,
      },
      reason,
      requestId: requestId ?? null,
    });
  } catch (error) {
    if (claim?._id)
      await DeviceClaim.deleteOne({ _id: claim._id }).catch(() => undefined);
    if (credential?._id)
      await DeviceCredential.deleteOne({ _id: credential._id }).catch(
        () => undefined,
      );
    await Device.updateOne(
      { _id: device._id, commissioningState: "UNCLAIMED" },
      {
        $set: {
          commissioningState: "QUARANTINED",
          status: "DISABLED",
          masterId: device.masterId,
          siteId: device.siteId,
          buildingId: device.buildingId,
          floorId: device.floorId,
          locationId: device.locationId,
        },
      },
    ).catch(() => undefined);
    key.fill(0);
    throw error;
  }
  const provisioningBundle = makeProvisioningBundle(deviceId, key, nextVersion);
  key.fill(0);
  return {
    deviceId,
    claimPayload: {
      format: "campus-guardian-device-claim/v1",
      deviceId,
      claimSecret,
      expiresAt: expiresAt.toISOString(),
    },
    provisioningBundle,
    instruction:
      "Physically re-provision the quarantined node, then use the normal one-time claim and enrollment flow. It remains untrusted until cryptographic proof and fresh administrator approval succeed.",
  };
}

export async function cancelPendingCredentialRotation(
  deviceId: string,
  actorUserId: string,
  reason: string,
  requestId?: string,
) {
  const pending = await DeviceCredential.findOne({
    deviceId,
    status: "ROTATION_PENDING",
  }).lean();
  if (!pending)
    throw new AppError(
      404,
      "PENDING_ROTATION_NOT_FOUND",
      "No pending credential rotation exists",
    );
  const old = await DeviceCredential.findOne({
    deviceId,
    status: "ACTIVE",
    acceptUntil: pending.rotationExpiresAt,
  }).lean();
  if (
    !old ||
    !isRotationCancellationAllowed(pending.rotationExpiresAt, new Date())
  )
    throw new AppError(
      409,
      "ROTATION_RECOVERY_WINDOW_CLOSED",
      "The old credential overlap has expired; use the device recovery enrollment process",
    );
  const now = new Date();
  const pendingRevoked = await DeviceCredential.updateOne(
    {
      _id: pending._id,
      status: "ROTATION_PENDING",
      rotationExpiresAt: { $gt: now },
    },
    { $set: { status: "REVOKED", revokedAt: now, rotationExpiresAt: now } },
  );
  if (pendingRevoked.modifiedCount !== 1)
    throw new AppError(
      409,
      "ROTATION_STATE_RACE",
      "Credential rotation changed concurrently; reload and retry",
    );
  const oldRestored = await DeviceCredential.updateOne(
    { _id: old._id, status: "ACTIVE", acceptUntil: pending.rotationExpiresAt },
    { $set: { acceptUntil: null } },
  );
  if (oldRestored.modifiedCount !== 1) {
    await DeviceCredential.updateOne(
      { _id: pending._id, status: "REVOKED" },
      {
        $set: {
          status: "ROTATION_PENDING",
          revokedAt: null,
          rotationExpiresAt: pending.rotationExpiresAt,
        },
      },
    ).catch(() => undefined);
    throw new AppError(
      409,
      "ROTATION_STATE_RACE",
      "Old credential could not be restored; reload and inspect credential state",
    );
  }
  await AuditEvent.create({
    actorUserId,
    action: "DEVICE_CREDENTIAL_ROTATION_CANCELLED",
    resourceType: "DEVICE",
    resourceId: deviceId,
    before: {
      pendingKeyVersion: pending.keyVersion,
      activeKeyVersion: old.keyVersion,
    },
    after: {
      pendingKeyVersion: pending.keyVersion,
      status: "REVOKED",
      activeKeyVersion: old.keyVersion,
      acceptUntil: null,
    },
    reason,
    requestId: requestId ?? null,
  });
  return {
    deviceId,
    activeKeyVersion: old.keyVersion,
    cancelledKeyVersion: pending.keyVersion,
    status: "CANCELLED" as const,
  };
}
