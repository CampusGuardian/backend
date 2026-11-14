import { Router } from "express";
import { z } from "zod";
import { authenticate, requireGlobalAdmin, requireRoles } from "../middleware/authenticate";
import { startEnrollment, getEnrollmentStatus } from "../services/enrollmentService";

export const enrollmentRoutes = Router();
enrollmentRoutes.use(authenticate, requireRoles("ADMIN"), requireGlobalAdmin);

const startSchema = z.object({
  deviceId: z.string().min(3).max(128).regex(/^[A-Za-z0-9_-]+$/),
  claimSecret: z.string().length(43).regex(/^[A-Za-z0-9_-]{43}$/),
  masterId: z.string().min(3).max(128).regex(/^[A-Za-z0-9_-]+$/)
}).strict();

enrollmentRoutes.post("/sessions", async (req, res) => {
  const result = await startEnrollment(startSchema.parse(req.body), req.auth!.userId, req.header("x-request-id") ?? undefined);
  res.setHeader("Cache-Control", "no-store");
  res.status(201).json({ data: result });
});

enrollmentRoutes.get("/sessions/:sessionId", async (req, res) => {
  const sessionId = z.string().uuid().parse(req.params.sessionId);
  res.setHeader("Cache-Control", "no-store");
  res.json({ data: await getEnrollmentStatus(sessionId) });
});
