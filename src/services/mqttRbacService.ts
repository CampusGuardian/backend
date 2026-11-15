import { createHash, randomBytes } from "node:crypto";
import { Device } from "../models/Device";
import { DeviceCredential } from "../models/DeviceCredential";
import { MasterBrokerCredential } from "../models/MasterBrokerCredential";
import { AuditEvent } from "../models/AuditEvent";
import { AppError } from "../lib/errors";

const safe = (value: string) => /^[A-Za-z0-9_-]{1,128}$/.test(value);

export function masterBrokerUsername(masterId: string): string {
  return `cg-master-${createHash("sha256").update(masterId).digest("hex").slice(0, 20)}`;
}

export function buildMasterTopicPermissions(master: {
  deviceId: string;
  siteId: string;
  floorId: string;
}) {
  for (const value of [master.deviceId, master.siteId, master.floorId]) {
    if (!safe(value))
      throw new AppError(
        422,
        "INVALID_MQTT_IDENTITY",
        "Registry identity contains a character that is unsafe for MQTT topic generation",
      );
  }
  const base = `cg/v1/${master.siteId}/${master.floorId}/masters/${master.deviceId}`;
  return {
    // Do not grant legacy telemetry/status publishing: those JSON paths are
    // intentionally rejected because they bypass the node's HMAC runtime frame.
    publish: [
      `${base}/ack`,
      `${base}/enrollment/event`,
      `${base}/runtime/event`,
    ].sort(),
    subscribe: [`${base}/command`, `${base}/enrollment/command`].sort(),
  };
}

async function assertActiveAssignedMaster(masterId: string) {
  const [master, deviceCredential] = await Promise.all([
    Device.findOne({
      deviceId: masterId,
      deviceRole: "MASTER",
      commissioningState: "ACTIVE",
    }).lean(),
    DeviceCredential.exists({
      deviceId: masterId,
      status: "ACTIVE",
      $or: [
        { acceptUntil: null },
        { acceptUntil: { $exists: false } },
        { acceptUntil: { $gt: new Date() } },
      ],
    }),
  ]);
  if (!master || !deviceCredential)
    throw new AppError(
      404,
      "ACTIVE_MASTER_NOT_FOUND",
      "An active, cryptographically commissioned Master is required",
    );
  if (!master.siteId || !master.floorId || !master.locationId)
    throw new AppError(
      409,
      "MASTER_ASSIGNMENT_INCOMPLETE",
      "Master must have an approved site, floor and location before MQTT credentials can be issued",
    );
  return master;
}

export async function issueMasterBrokerCredential(
  masterId: string,
  actorUserId: string,
  requestId?: string,
) {
  const master = await assertActiveAssignedMaster(masterId);
  const existing = await MasterBrokerCredential.findOne({ masterId }).lean();
  if (existing?.status === "ACTIVE")
    throw new AppError(
      409,
      "MQTT_CREDENTIAL_ALREADY_ACTIVE",
      "Master already has an active MQTT credential; use the rotation endpoint",
    );

  const username = masterBrokerUsername(masterId);
  const password = randomBytes(32).toString("base64url");
  const now = new Date();
  let record;
  try {
    if (existing) {
      record = await MasterBrokerCredential.findOneAndUpdate(
        {
          _id: existing._id,
          status: "REVOKED",
          credentialVersion: existing.credentialVersion,
        },
        {
          $set: {
            username,
            status: "ACTIVE",
            rotatedAt: now,
            revokedAt: null,
            issuedBy: actorUserId,
          },
          $inc: { credentialVersion: 1 },
        },
        { new: true, runValidators: true },
      ).lean();
      if (!record)
        throw new AppError(
          409,
          "MQTT_CREDENTIAL_RACE",
          "Credential state changed; reload and retry",
        );
    } else {
      record = await MasterBrokerCredential.create({
        masterId,
        username,
        credentialVersion: 1,
        status: "ACTIVE",
        issuedAt: now,
        issuedBy: actorUserId,
      });
    }
  } catch (error: any) {
    if (error instanceof AppError) throw error;
    if (error?.code === 11000)
      throw new AppError(
        409,
        "MQTT_CREDENTIAL_RACE",
        "A credential was created concurrently; reload and retry",
      );
    throw error;
  }
  try {
    await AuditEvent.create({
      actorUserId,
      action: "MASTER_MQTT_CREDENTIAL_ISSUED",
      resourceType: "MASTER",
      resourceId: masterId,
      before: existing
        ? {
            status: existing.status,
            credentialVersion: existing.credentialVersion,
          }
        : null,
      after: {
        username,
        credentialVersion: record.credentialVersion,
        status: "ACTIVE",
      },
      requestId: requestId ?? null,
    });
  } catch (error) {
    await MasterBrokerCredential.updateOne(
      { _id: record._id, status: "ACTIVE" },
      { $set: { status: "REVOKED", revokedAt: new Date() } },
    ).catch(() => undefined);
    throw error;
  }
  return {
    masterId,
    username,
    password,
    credentialVersion: record.credentialVersion,
    status: "ACTIVE" as const,
  };
}

export async function rotateMasterBrokerCredential(
  masterId: string,
  actorUserId: string,
  requestId?: string,
) {
  await assertActiveAssignedMaster(masterId);
  const existing = await MasterBrokerCredential.findOne({
    masterId,
    status: "ACTIVE",
  }).lean();
  if (!existing)
    throw new AppError(
      404,
      "ACTIVE_MQTT_CREDENTIAL_NOT_FOUND",
      "Master has no active MQTT credential to rotate",
    );
  const password = randomBytes(32).toString("base64url");
  const now = new Date();
  const updated = await MasterBrokerCredential.findOneAndUpdate(
    {
      _id: existing._id,
      status: "ACTIVE",
      credentialVersion: existing.credentialVersion,
    },
    {
      $inc: { credentialVersion: 1 },
      $set: { rotatedAt: now, issuedBy: actorUserId },
    },
    { new: true, runValidators: true },
  ).lean();
  if (!updated)
    throw new AppError(
      409,
      "MQTT_CREDENTIAL_RACE",
      "Credential changed concurrently; no new secret was issued",
    );
  try {
    await AuditEvent.create({
      actorUserId,
      action: "MASTER_MQTT_CREDENTIAL_ROTATED",
      resourceType: "MASTER",
      resourceId: masterId,
      before: {
        username: existing.username,
        credentialVersion: existing.credentialVersion,
      },
      after: {
        username: updated.username,
        credentialVersion: updated.credentialVersion,
        status: updated.status,
      },
      requestId: requestId ?? null,
    });
  } catch (error) {
    await MasterBrokerCredential.updateOne(
      {
        _id: updated._id,
        status: "ACTIVE",
        credentialVersion: updated.credentialVersion,
      },
      {
        $set: {
          credentialVersion: existing.credentialVersion,
          rotatedAt: existing.rotatedAt,
          issuedBy: existing.issuedBy,
        },
      },
    ).catch(() => undefined);
    throw error;
  }
  return {
    masterId,
    username: updated.username,
    password,
    credentialVersion: updated.credentialVersion,
    status: "ACTIVE" as const,
  };
}

export async function revokeMasterBrokerCredential(
  masterId: string,
  actorUserId: string,
  requestId?: string,
) {
  const current = await MasterBrokerCredential.findOne({
    masterId,
    status: "ACTIVE",
  }).lean();
  if (!current)
    throw new AppError(
      404,
      "ACTIVE_MQTT_CREDENTIAL_NOT_FOUND",
      "Master has no active MQTT credential",
    );
  const now = new Date();
  const updated = await MasterBrokerCredential.findOneAndUpdate(
    {
      _id: current._id,
      status: "ACTIVE",
      credentialVersion: current.credentialVersion,
    },
    { $set: { status: "REVOKED", revokedAt: now } },
    { new: true },
  ).lean();
  if (!updated)
    throw new AppError(
      409,
      "MQTT_CREDENTIAL_RACE",
      "Credential changed concurrently; reload and retry",
    );
  try {
    await AuditEvent.create({
      actorUserId,
      action: "MASTER_MQTT_CREDENTIAL_REVOKED",
      resourceType: "MASTER",
      resourceId: masterId,
      before: {
        username: current.username,
        credentialVersion: current.credentialVersion,
        status: "ACTIVE",
      },
      after: {
        username: updated.username,
        credentialVersion: updated.credentialVersion,
        status: "REVOKED",
      },
      requestId: requestId ?? null,
    });
  } catch (error) {
    await MasterBrokerCredential.updateOne(
      {
        _id: updated._id,
        status: "REVOKED",
        credentialVersion: current.credentialVersion,
      },
      { $set: { status: "ACTIVE", revokedAt: current.revokedAt } },
    ).catch(() => undefined);
    throw error;
  }
  return {
    masterId,
    username: updated.username,
    credentialVersion: updated.credentialVersion,
    status: "REVOKED" as const,
  };
}

export async function getMqttRbacManifest() {
  const [masters, credentials, activeDeviceCredentials] = await Promise.all([
    Device.find({ deviceRole: "MASTER", commissioningState: "ACTIVE" })
      .select("deviceId siteId floorId locationId")
      .lean(),
    MasterBrokerCredential.find({ status: "ACTIVE" })
      .select("masterId username credentialVersion")
      .lean(),
    DeviceCredential.find({
      status: "ACTIVE",
      $or: [
        { acceptUntil: null },
        { acceptUntil: { $exists: false } },
        { acceptUntil: { $gt: new Date() } },
      ],
    })
      .select("deviceId")
      .lean(),
  ]);
  const credentialByMaster = new Map<string, (typeof credentials)[number]>();
  for (const credential of credentials)
    credentialByMaster.set(credential.masterId, credential);
  const activeDeviceCredentialIds = new Set(
    activeDeviceCredentials.map((c) => c.deviceId),
  );
  const output: Array<Record<string, unknown>> = [];
  const blocked: Array<{ masterId: string; reason: string }> = [];
  for (const master of masters) {
    const credential = credentialByMaster.get(master.deviceId);
    if (!credential) continue;
    if (!activeDeviceCredentialIds.has(master.deviceId)) {
      blocked.push({
        masterId: master.deviceId,
        reason: "MASTER_DEVICE_CREDENTIAL_NOT_ACTIVE",
      });
      continue;
    }
    if (!master.siteId || !master.floorId || !master.locationId) {
      blocked.push({
        masterId: master.deviceId,
        reason: "MASTER_ASSIGNMENT_INCOMPLETE",
      });
      continue;
    }
    const assignedNodes = await Device.find({
      deviceRole: "SENSING_NODE",
      commissioningState: "ACTIVE",
      masterId: master.deviceId,
      siteId: master.siteId,
      floorId: master.floorId,
    })
      .select("deviceId")
      .lean();
    const permissions = buildMasterTopicPermissions({
      deviceId: master.deviceId,
      siteId: master.siteId,
      floorId: master.floorId,
    });
    output.push({
      masterId: master.deviceId,
      siteId: master.siteId,
      floorId: master.floorId,
      username: credential.username,
      credentialVersion: credential.credentialVersion,
      assignedNodeIds: assignedNodes.map((n) => n.deviceId).sort(),
      permissions,
    });
  }
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    backendPermissions: {
      publish: [
        "cg/v1/+/+/masters/+/command",
        "cg/v1/+/+/masters/+/enrollment/command",
      ],
      subscribe: [
        "cg/v1/+/+/masters/+/ack",
        "cg/v1/+/+/masters/+/enrollment/event",
        "cg/v1/+/+/masters/+/runtime/event",
      ],
    },
    masters: output,
    blockedMasters: blocked,
  };
}
