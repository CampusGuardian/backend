// @ts-ignore - this package patches Express 4 async route error propagation at runtime.
import "express-async-errors";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import pinoHttp from "pino-http";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import { env, corsOrigins } from "./config/env";
import { logger } from "./lib/logger";
import { errorHandler, notFound } from "./lib/errors";
import { deviceRoutes } from "./routes/deviceRoutes";
import { authRoutes } from "./routes/authRoutes";
import { accountRoutes } from "./routes/accountRoutes";
import { notificationRoutes } from "./routes/notificationRoutes";
import { registryRoutes } from "./routes/registryRoutes";
import { configurationRoutes } from "./routes/configurationRoutes";
import { incidentRoutes } from "./routes/incidentRoutes";
import { deviceProvisioningRoutes } from "./routes/deviceProvisioningRoutes";
import { enrollmentRoutes } from "./routes/enrollmentRoutes";
import { internalEnrollmentRoutes } from "./routes/internalEnrollmentRoutes";
import { mqttSecurityRoutes } from "./routes/mqttSecurityRoutes";
import { demoRoutes } from "./routes/demoRoutes";
import type { Request } from "express";
import { isMqttConnected } from "./services/mqttService";

export const app = express();

app.disable("x-powered-by");
app.use(helmet());
app.use(cors({ origin: corsOrigins, credentials: true }));
app.use(
  express.json({
    limit: "32kb",
    verify: (req, _res, buffer) => {
      (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
    },
  }),
);
app.use(cookieParser());
app.use(pinoHttp({ logger }));

app.get("/health", (_req, res) => res.json({ status: "ok" }));
app.get("/ready", async (_req, res) => {
  const mongoose = await import("mongoose");
  const mongoReady = mongoose.default.connection.readyState === 1;
  const mqttReady = isMqttConnected();
  const ready = mongoReady && mqttReady;
  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "not_ready",
    mongo: mongoReady ? "connected" : "disconnected",
    mqtt: mqttReady ? "connected" : "disconnected",
  });
});

app.get(env.API_PREFIX, (_req, res) => {
  res.json({
    name: "Campus Guardian API",
    apiVersion: "v1",
    contractVersion: "1.0.0",
  });
});
app.use(
  `${env.API_PREFIX}/auth`,
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
  }),
  authRoutes,
);
app.use(
  `${env.API_PREFIX}/admin/mqtt`,
  rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
  }),
  mqttSecurityRoutes,
);
app.use(
  `${env.API_PREFIX}/admin`,
  rateLimit({
    windowMs: 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
  }),
  deviceProvisioningRoutes,
);
app.use(
  `${env.API_PREFIX}/enrollment`,
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
  }),
  enrollmentRoutes,
);
app.use(
  `${env.API_PREFIX}/internal`,
  rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: true,
    legacyHeaders: false,
  }),
  internalEnrollmentRoutes,
);
app.use(`${env.API_PREFIX}/demo`, demoRoutes);
app.use(
  `${env.API_PREFIX}/accounts`,
  rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false }),
  accountRoutes,
);
app.use(`${env.API_PREFIX}/notifications`, notificationRoutes);
app.use(`${env.API_PREFIX}/devices`, deviceRoutes);
app.use(`${env.API_PREFIX}/registry`, registryRoutes);
app.use(`${env.API_PREFIX}`, configurationRoutes);
app.use(`${env.API_PREFIX}`, incidentRoutes);

app.use(notFound);
app.use(errorHandler);
