import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Device } from "../models/Device";
import { DeviceClaim } from "../models/DeviceClaim";
import { DeviceCredential } from "../models/DeviceCredential";
import { EnrollmentSession } from "../models/EnrollmentSession";
import { EnrollmentRecord } from "../models/EnrollmentRecord";
import { AuditEvent } from "../models/AuditEvent";
import { decryptDeviceKey } from "../crypto/deviceKeyEncryption";
import {
  createEnrollmentProof,
  decodeBase64Url32,
  ENROLLMENT_PROTOCOL_VERSION,
  safeEqual,
} from "../crypto/enrollmentProof";
import { AppError } from "../lib/errors";

const SESSION_TTL_MS = 5 * 60 * 1000;
const MAX_PROOF_ATTEMPTS = 5;
const MAX_CHALLENGE_DELIVERIES = 10;

export async function startEnrollment(
  input: { deviceId: string; claimSecret: string; masterId: string },
  actorUserId: string,
  requestId?: string,
) {
  const device = await Device.findOne({ deviceId: input.deviceId });
  if (!device)
    throw new AppError(404, "DEVICE_NOT_FOUND", "Device was not found");
  if (
    device.deviceRole !== "SENSING_NODE" ||
    device.commissioningState !== "UNCLAIMED"
  ) {
    throw new AppError(
      409,
      "DEVICE_NOT_ENROLLABLE",
      "Only an unclaimed sensing node can start this enrollment flow",
    );
  }

  const master = await Device.findOne({
    deviceId: input.masterId,
    deviceRole: "MASTER",
    commissioningState: "ACTIVE",
  }).lean();
  if (!master)
    throw new AppError(
      422,
      "MASTER_NOT_ACTIVE",
      "Enrollment requires an active registered Master",
    );
  if (!master.siteId || !master.floorId)
    throw new AppError(
      422,
      "MASTER_ROUTE_INCOMPLETE",
      "Enrollment requires the Master to have an approved site and floor assignment",
    );
  const masterCredential = await DeviceCredential.findOne({
    deviceId: input.masterId,
    status: "ACTIVE",
    $or: [
      { acceptUntil: null },
      { acceptUntil: { $exists: false } },
      { acceptUntil: { $gt: new Date() } },
    ],
  }).lean();
  if (!masterCredential)
    throw new AppError(
      422,
      "MASTER_CREDENTIAL_INACTIVE",
      "Enrollment requires an active Master credential",
    );

  const credential = await DeviceCredential.findOne({
    deviceId: input.deviceId,
    status: "PENDING",
  }).lean();
  if (!credential)
    throw new AppError(
      409,
      "DEVICE_CREDENTIAL_UNAVAILABLE",
      "Device has no pending credential available for enrollment",
    );

  const now = new Date();
  await EnrollmentSession.updateMany(
    {
      deviceId: input.deviceId,
      status: "AUTHENTICATING",
      expiresAt: { $lte: now },
    },
    {
      $set: {
        status: "EXPIRED",
        cleanupAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      },
    },
  );
  if (
    await EnrollmentSession.exists({
      deviceId: input.deviceId,
      status: "AUTHENTICATING",
      expiresAt: { $gt: now },
    })
  ) {
    throw new AppError(
      409,
      "ENROLLMENT_ALREADY_IN_PROGRESS",
      "This device already has an active enrollment session",
    );
  }

  const claimSecretHash = createHash("sha256")
    .update(input.claimSecret, "utf8")
    .digest("hex");
  const consumedClaim = await DeviceClaim.findOneAndUpdate(
    {
      deviceId: input.deviceId,
      claimSecretHash,
      status: "AVAILABLE",
      consumedAt: null,
      expiresAt: { $gt: now },
    },
    { $set: { status: "CONSUMED", consumedAt: now } },
    { new: true },
  );
  if (!consumedClaim)
    throw new AppError(
      401,
      "INVALID_OR_USED_CLAIM",
      "Claim secret is invalid, expired or already used",
    );

  const sessionId = randomUUID();
  const challenge = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  try {
    await EnrollmentSession.create({
      sessionId,
      deviceId: input.deviceId,
      masterId: input.masterId,
      initiatedBy: actorUserId,
      challenge,
      protocolVersion: ENROLLMENT_PROTOCOL_VERSION,
      keyVersion: credential.keyVersion,
      status: "AUTHENTICATING",
      expiresAt,
      cleanupAt: new Date(expiresAt.getTime() + 30 * 24 * 60 * 60 * 1000),
      attemptCount: 0,
      challengeDeliveryCount: 0,
    });
    await EnrollmentRecord.create({
      sessionId,
      deviceId: input.deviceId,
      masterId: input.masterId,
      initiatedBy: actorUserId,
      result: "STARTED",
    });
    await AuditEvent.create({
      actorUserId,
      action: "DEVICE_ENROLLMENT_STARTED",
      resourceType: "DEVICE",
      resourceId: input.deviceId,
      before: { commissioningState: device.commissioningState },
      after: { sessionId, masterId: input.masterId, expiresAt },
      reason: null,
      requestId: requestId ?? null,
    });
  } catch (error) {
    await EnrollmentRecord.deleteOne({ sessionId }).catch(() => undefined);
    await EnrollmentSession.deleteOne({ sessionId }).catch(() => undefined);
    // Claim consumption is deliberately fail-closed. If persistence fails after consumption,
    // an administrator must reprovision/reissue a claim rather than silently reuse the secret.
    throw error;
  }
  return {
    sessionId,
    deviceId: input.deviceId,
    masterId: input.masterId,
    protocolVersion: ENROLLMENT_PROTOCOL_VERSION,
    expiresAt,
  };
}

export async function getEnrollmentStatus(sessionId: string) {
  const initial = await EnrollmentSession.findOne({ sessionId }).select(
    "-challenge",
  );
  if (!initial)
    throw new AppError(
      404,
      "ENROLLMENT_SESSION_NOT_FOUND",
      "Enrollment session was not found",
    );
  if (initial.status === "AUTHENTICATING" && initial.expiresAt <= new Date()) {
    initial.status = "EXPIRED";
    initial.cleanupAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await initial.save();
    await EnrollmentRecord.updateOne(
      { sessionId },
      {
        $set: {
          result: "EXPIRED",
          failureReason: "SESSION_EXPIRED",
          updatedAt: new Date(),
        },
      },
    );
  }
  const session = initial.toObject();
  return {
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    masterId: session.masterId,
    status: session.status,
    expiresAt: session.expiresAt,
    attemptCount: session.attemptCount,
    proofVerifiedAt: session.proofVerifiedAt,
    failureCode: session.failureCode,
  };
}

export async function getChallengeForMaster(
  sessionId: string,
  masterId: string,
) {
  const now = new Date();
  const session = await EnrollmentSession.findOne({
    sessionId,
    masterId,
    status: "AUTHENTICATING",
    expiresAt: { $gt: now },
  }).select("+challenge");
  if (!session)
    throw new AppError(
      404,
      "ENROLLMENT_SESSION_UNAVAILABLE",
      "Enrollment session is unavailable or expired",
    );
  if (session.challengeDeliveryCount >= MAX_CHALLENGE_DELIVERIES) {
    throw new AppError(
      429,
      "CHALLENGE_DELIVERY_LIMIT",
      "Challenge delivery limit has been reached",
    );
  }
  const updated = await EnrollmentSession.findOneAndUpdate(
    {
      sessionId,
      masterId,
      status: "AUTHENTICATING",
      expiresAt: { $gt: now },
      challengeDeliveryCount: { $lt: MAX_CHALLENGE_DELIVERIES },
    },
    {
      $inc: { challengeDeliveryCount: 1 },
      $set: { lastChallengeDeliveredAt: now },
    },
    { new: true },
  ).select("+challenge");
  if (!updated)
    throw new AppError(
      409,
      "ENROLLMENT_SESSION_CHANGED",
      "Enrollment session is no longer available",
    );
  return {
    protocolVersion: updated.protocolVersion,
    sessionId: updated.sessionId,
    deviceId: updated.deviceId,
    masterId: updated.masterId,
    challenge: updated.challenge,
    keyVersion: updated.keyVersion,
    expiresAt: updated.expiresAt,
  };
}

export async function submitDeviceProof(
  sessionId: string,
  masterId: string,
  input: {
    deviceId: string;
    protocolVersion: string;
    challenge: string;
    proof: string;
    keyVersion: number;
  },
  requestId?: string,
) {
  const now = new Date();
  const session = await EnrollmentSession.findOne({
    sessionId,
    masterId,
    deviceId: input.deviceId,
    status: "AUTHENTICATING",
    expiresAt: { $gt: now },
  }).select("+challenge");
  if (!session)
    throw new AppError(
      404,
      "ENROLLMENT_SESSION_UNAVAILABLE",
      "Enrollment session is unavailable or expired",
    );

  const suppliedChallenge = decodeBase64Url32(input.challenge);
  const storedChallenge = decodeBase64Url32(session.challenge);
  const suppliedProof = decodeBase64Url32(input.proof);
  if (
    !suppliedChallenge ||
    !storedChallenge ||
    !suppliedProof ||
    input.protocolVersion !== session.protocolVersion ||
    input.keyVersion !== session.keyVersion ||
    !safeEqual(suppliedChallenge, storedChallenge)
  ) {
    return recordInvalidProof(sessionId, input.deviceId, masterId);
  }

  const credential = await DeviceCredential.findOne({
    deviceId: input.deviceId,
    keyVersion: session.keyVersion,
    status: "PENDING",
  }).select("+encryptedDeviceKey");
  if (!credential)
    throw new AppError(
      409,
      "DEVICE_CREDENTIAL_UNAVAILABLE",
      "Pending device credential is unavailable",
    );
  const key = decryptDeviceKey(
    credential.encryptedDeviceKey,
    input.deviceId,
    credential.keyVersion,
  );
  let expectedProof: Buffer;
  try {
    expectedProof = createEnrollmentProof(key, {
      protocolVersion: session.protocolVersion,
      sessionId,
      deviceId: input.deviceId,
      masterId,
      challenge: storedChallenge,
    });
  } finally {
    key.fill(0);
  }
  if (!safeEqual(expectedProof, suppliedProof))
    return recordInvalidProof(sessionId, input.deviceId, masterId);

  // The status compare-and-set ensures only one concurrent proof submission wins.
  const completed = await EnrollmentSession.findOneAndUpdate(
    {
      sessionId,
      masterId,
      status: "AUTHENTICATING",
      expiresAt: { $gt: now },
      attemptCount: { $lt: MAX_PROOF_ATTEMPTS },
    },
    {
      $set: {
        status: "PENDING_APPROVAL",
        proofVerifiedAt: now,
        failureCode: null,
        cleanupAt: null,
      },
    },
    { new: true },
  );
  if (!completed)
    throw new AppError(
      409,
      "ENROLLMENT_SESSION_ALREADY_COMPLETED",
      "Enrollment session has already completed or expired",
    );

  const credentialUpdate = await DeviceCredential.updateOne(
    {
      deviceId: input.deviceId,
      keyVersion: session.keyVersion,
      status: "PENDING",
    },
    { $set: { status: "ACTIVE" } },
  );
  if (credentialUpdate.modifiedCount !== 1) {
    await EnrollmentSession.updateOne(
      { sessionId, status: "PENDING_APPROVAL" },
      {
        $set: {
          status: "FAILED",
          failureCode: "CREDENTIAL_STATE_CHANGED",
          cleanupAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
      },
    );
    await EnrollmentRecord.updateOne(
      { sessionId },
      {
        $set: {
          result: "FAILED",
          failureReason: "CREDENTIAL_STATE_CHANGED",
          updatedAt: new Date(),
        },
      },
    );
    throw new AppError(
      409,
      "DEVICE_CREDENTIAL_STATE_CHANGED",
      "Device credential changed during enrollment; proof was not accepted",
    );
  }
  const deviceUpdate = await Device.updateOne(
    {
      deviceId: input.deviceId,
      deviceRole: "SENSING_NODE",
      commissioningState: "UNCLAIMED",
    },
    { $set: { commissioningState: "PENDING_APPROVAL" } },
  );
  if (deviceUpdate.modifiedCount !== 1) {
    await EnrollmentSession.updateOne(
      { sessionId, status: "PENDING_APPROVAL" },
      {
        $set: {
          status: "FAILED",
          failureCode: "DEVICE_STATE_CHANGED",
          cleanupAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
      },
    );
    await DeviceCredential.updateOne(
      { deviceId: input.deviceId, keyVersion: session.keyVersion },
      { $set: { status: "PENDING" } },
    );
    await EnrollmentRecord.updateOne(
      { sessionId },
      {
        $set: {
          result: "FAILED",
          failureReason: "DEVICE_STATE_CHANGED",
          updatedAt: new Date(),
        },
      },
    );
    throw new AppError(
      409,
      "DEVICE_STATE_CHANGED",
      "Device state changed during enrollment; proof was not accepted",
    );
  }

  await EnrollmentRecord.updateOne(
    { sessionId },
    { $set: { result: "PROOF_VERIFIED", updatedAt: now, failureReason: null } },
  );
  await AuditEvent.create({
    actorUserId: session.initiatedBy,
    action: "DEVICE_PROOF_VERIFIED",
    resourceType: "DEVICE",
    resourceId: input.deviceId,
    before: { commissioningState: "UNCLAIMED", credentialStatus: "PENDING" },
    after: {
      commissioningState: "PENDING_APPROVAL",
      credentialStatus: "ACTIVE",
      sessionId,
      masterId,
    },
    reason: null,
    requestId: requestId ?? null,
  });
  return {
    accepted: true,
    sessionId,
    deviceId: input.deviceId,
    status: "PENDING_APPROVAL" as const,
  };
}

async function recordInvalidProof(
  sessionId: string,
  deviceId: string,
  masterId: string,
): Promise<never> {
  const updated = await EnrollmentSession.findOneAndUpdate(
    {
      sessionId,
      masterId,
      status: "AUTHENTICATING",
      expiresAt: { $gt: new Date() },
      attemptCount: { $lt: MAX_PROOF_ATTEMPTS },
    },
    { $inc: { attemptCount: 1 } },
    { new: true },
  );
  if (updated && updated.attemptCount >= MAX_PROOF_ATTEMPTS) {
    await EnrollmentSession.updateOne(
      { sessionId, status: "AUTHENTICATING" },
      {
        $set: {
          status: "FAILED",
          failureCode: "PROOF_ATTEMPTS_EXCEEDED",
          cleanupAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
      },
    );
    await EnrollmentRecord.updateOne(
      { sessionId },
      {
        $set: {
          result: "FAILED",
          failureReason: "PROOF_ATTEMPTS_EXCEEDED",
          updatedAt: new Date(),
        },
      },
    );
    await AuditEvent.create({
      actorUserId: updated.initiatedBy,
      action: "DEVICE_ENROLLMENT_FAILED",
      resourceType: "DEVICE",
      resourceId: deviceId,
      before: { status: "AUTHENTICATING" },
      after: { status: "FAILED", sessionId, masterId },
      reason: "PROOF_ATTEMPTS_EXCEEDED",
      requestId: null,
    });
  }
  throw new AppError(401, "DEVICE_PROOF_INVALID", "Device proof is invalid");
}
