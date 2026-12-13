import { Router } from "express";
import { z } from "zod";
import {
  authenticate,
  requireGlobalAdmin,
  requireRoles,
} from "../middleware/authenticate";
import {
  startEnrollment,
  getEnrollmentStatus,
  getLatestEnrollmentForDevice,
  getChallengeForMaster,
} from "../services/enrollmentService";
import { EnrollmentSession } from "../models/EnrollmentSession";
import { Device } from "../models/Device";
import { publishEnrollmentChallenge } from "../services/mqttService";
import { randomUUID } from "node:crypto";
import { logger } from "../lib/logger";
import { AppError } from "../lib/errors";

export const enrollmentRoutes = Router();
enrollmentRoutes.use(authenticate, requireRoles("ADMIN"), requireGlobalAdmin);

const startSchema = z
  .object({
    deviceId: z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
    claimSecret: z
      .string()
      .length(43)
      .regex(/^[A-Za-z0-9_-]{43}$/),
    masterId: z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();

async function dispatchChallenge(sessionId: string) {
  const session = await EnrollmentSession.findOne({
    sessionId,
    status: "AUTHENTICATING",
    expiresAt: { $gt: new Date() },
  }).lean();
  if (!session) throw new Error("Enrollment session is not dispatchable");
  const master = await Device.findOne({
    deviceId: session.masterId,
    deviceRole: "MASTER",
    commissioningState: "ACTIVE",
  }).lean();
  if (!master || !master.siteId || !master.floorId)
    throw new Error(
      "Bound Master is inactive or missing site/floor assignment",
    );
  const challenge = await getChallengeForMaster(sessionId, session.masterId);
  const envelope = {
    schemaVersion: 1,
    messageType: "enrollment.challenge",
    messageId: randomUUID(),
    issuedAt: new Date().toISOString(),
    sessionId: challenge.sessionId,
    deviceId: challenge.deviceId,
    masterId: challenge.masterId,
    protocolVersion: challenge.protocolVersion,
    challenge: challenge.challenge,
    keyVersion: challenge.keyVersion,
    expiresAt: challenge.expiresAt.toISOString(),
    expiresAtUnixMs: challenge.expiresAt.getTime(),
  };
  logger.info({
    sessionId: envelope.sessionId,
    deviceId: envelope.deviceId,
    masterId: envelope.masterId,
    keyVersion: envelope.keyVersion,
    protocolVersion: envelope.protocolVersion,
    messageId: envelope.messageId,
  }, "Enrollment challenge dispatched to Master MQTT topic");
  await publishEnrollmentChallenge(master, envelope);
  return {
    messageId: envelope.messageId,
    topicScope: {
      siteId: master.siteId,
      floorId: master.floorId,
      masterId: master.deviceId,
    },
  };
}

enrollmentRoutes.post("/sessions", async (req, res) => {
  const result = await startEnrollment(
    startSchema.parse(req.body),
    req.auth!.userId,
    req.header("x-request-id") ?? undefined,
  );
  res.setHeader("Cache-Control", "no-store");
  try {
    const dispatch = await dispatchChallenge(result.sessionId);
    res
      .status(201)
      .json({ data: { ...result, dispatchStatus: "PUBLISHED", dispatch } });
  } catch (error) {
    logger.error(
      { sessionId: result.sessionId, masterId: result.masterId, err: error },
      "Enrollment challenge MQTT dispatch failed; session remains retryable until expiry",
    );
    res
      .status(202)
      .json({
        data: {
          ...result,
          dispatchStatus: "NOT_PUBLISHED",
          retryEndpoint: `${req.baseUrl}/sessions/${result.sessionId}/dispatch`,
        },
      });
  }
});

enrollmentRoutes.post("/sessions/:sessionId/dispatch", async (req, res) => {
  z.object({})
    .strict()
    .parse(req.body ?? {});
  const sessionId = z.string().uuid().parse(req.params.sessionId);
  const dispatch = await dispatchChallenge(sessionId);
  res.setHeader("Cache-Control", "no-store");
  res.json({ data: { sessionId, dispatchStatus: "PUBLISHED", dispatch } });
});

enrollmentRoutes.get("/devices/:deviceId/latest", async (req, res) => {
  const deviceId = z.string().min(3).max(128).regex(/^[A-Za-z0-9_-]+$/).parse(req.params.deviceId);
  const device = await Device.findOne({ deviceId }).select("deviceId").lean();
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  res.setHeader("Cache-Control", "no-store");
  res.json({ data: await getLatestEnrollmentForDevice(deviceId) });
});

enrollmentRoutes.get("/sessions/:sessionId", async (req, res) => {
  const sessionId = z.string().uuid().parse(req.params.sessionId);
  res.setHeader("Cache-Control", "no-store");
  res.json({ data: await getEnrollmentStatus(sessionId) });
});
