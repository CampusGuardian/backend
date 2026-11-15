import { Router, type Response } from "express";
import { authenticate, requireGlobalAdmin, requireRoles } from "../middleware/authenticate";
import { getMqttRbacManifest, issueMasterBrokerCredential, revokeMasterBrokerCredential, rotateMasterBrokerCredential } from "../services/mqttRbacService";
import { z } from "zod";
import { AppError } from "../lib/errors";

export const mqttSecurityRoutes = Router();
mqttSecurityRoutes.use(authenticate, requireRoles("ADMIN"), requireGlobalAdmin);
const masterIdSchema = z.string().min(3).max(128).regex(/^[A-Za-z0-9_-]+$/);

function noStore(res: Response) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
}

mqttSecurityRoutes.post("/masters/:masterId/mqtt-credentials", async (req, res) => {
  if (process.env.NODE_ENV === "production" && !req.secure) throw new AppError(403, "HTTPS_REQUIRED", "MQTT credential issuance requires HTTPS");
  const masterId = masterIdSchema.parse(req.params.masterId);
  const result = await issueMasterBrokerCredential(masterId, req.auth!.userId, req.header("x-request-id") ?? undefined);
  noStore(res);
  res.status(201).json({ data: { ...result, warning: "The password is shown once. Hash it with the HiveMQ File RBAC extension password generator; never place plaintext in credentials.xml." } });
});

mqttSecurityRoutes.post("/masters/:masterId/mqtt-credentials/rotate", async (req, res) => {
  if (process.env.NODE_ENV === "production" && !req.secure) throw new AppError(403, "HTTPS_REQUIRED", "MQTT credential rotation requires HTTPS");
  const masterId = masterIdSchema.parse(req.params.masterId);
  const result = await rotateMasterBrokerCredential(masterId, req.auth!.userId, req.header("x-request-id") ?? undefined);
  noStore(res);
  res.json({ data: { ...result, warning: "The password is shown once. Update the broker RBAC file, reload/restart the extension, and reconnect the Master." } });
});

mqttSecurityRoutes.post("/masters/:masterId/mqtt-credentials/revoke", async (req, res) => {
  const masterId = masterIdSchema.parse(req.params.masterId);
  const result = await revokeMasterBrokerCredential(masterId, req.auth!.userId, req.header("x-request-id") ?? undefined);
  res.json({ data: { ...result, warning: "Remove this user from the broker RBAC file and force the existing Master connection to reconnect; file changes do not retroactively disconnect an established session." } });
});

mqttSecurityRoutes.get("/rbac-manifest", async (_req, res) => {
  const manifest = await getMqttRbacManifest();
  noStore(res);
  res.json({ data: manifest });
});
