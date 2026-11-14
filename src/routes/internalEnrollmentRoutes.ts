import { Router } from "express";
import { z } from "zod";
import { authenticateMaster } from "../middleware/masterAuthentication";
import { getChallengeForMaster, submitDeviceProof } from "../services/enrollmentService";

export const internalEnrollmentRoutes = Router();
internalEnrollmentRoutes.use(authenticateMaster);

internalEnrollmentRoutes.post("/enrollment/:sessionId/challenge", async (req, res) => {
  z.object({}).strict().parse(req.body ?? {});
  const sessionId = z.string().uuid().parse(req.params.sessionId);
  const challenge = await getChallengeForMaster(sessionId, req.master!.deviceId);
  res.setHeader("Cache-Control", "no-store");
  res.json({ data: challenge });
});

const proofSchema = z.object({
  deviceId: z.string().min(3).max(128),
  protocolVersion: z.literal("CG-ENROLLMENT-HMAC-SHA256-V1"),
  challenge: z.string().length(43),
  proof: z.string().length(43),
  keyVersion: z.number().int().min(1)
}).strict();

internalEnrollmentRoutes.post("/enrollment/:sessionId/proof", async (req, res) => {
  const sessionId = z.string().uuid().parse(req.params.sessionId);
  const input = proofSchema.parse(req.body);
  const result = await submitDeviceProof(sessionId, req.master!.deviceId, input, req.header("x-request-id") ?? undefined);
  res.setHeader("Cache-Control", "no-store");
  res.json({ data: result });
});
