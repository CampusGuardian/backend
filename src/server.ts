import mongoose from "mongoose";
import { createServer } from "node:http";
import { initializeRealtime } from "./realtime/socket";
import { app } from "./app";
import { env } from "./config/env";
import { logger } from "./lib/logger";
import { startMqtt, stopMqtt } from "./services/mqttService";
import { refreshDeviceHealth } from "./services/deviceHealthService";
import { Device } from "./models/Device";
import { Telemetry } from "./models/Telemetry";
import { DeviceHealthEvent } from "./models/DeviceHealthEvent";
import { DeviceConfiguration } from "./models/DeviceConfiguration";
import { CommandJob } from "./models/CommandJob";
import { Incident } from "./models/Incident";
import { MaintenanceTicket } from "./models/MaintenanceTicket";
import { retryPendingCommands } from "./services/commandService";

async function main() {
  await mongoose.connect(env.MONGODB_URI);
  logger.info("MongoDB connected");

  await Promise.all([
    Device.init(),
    Telemetry.init(),
    DeviceHealthEvent.init(),
    DeviceConfiguration.init(),
    CommandJob.init(),
    Incident.init(),
    MaintenanceTicket.init(),
  ]);
  logger.info("Core device and telemetry indexes ready");
  startMqtt();
  const commandTimer = setInterval(() => {
    void retryPendingCommands().catch((err) =>
      logger.error({ err }, "Command retry scheduler failed"),
    );
  }, 5000);
  const healthTimer = setInterval(() => {
    void refreshDeviceHealth(
      env.DEVICE_STALE_AFTER_SECONDS,
      env.DEVICE_OFFLINE_AFTER_SECONDS,
    ).catch((err) => logger.error({ err }, "Device health refresh failed"));
  }, env.DEVICE_HEALTH_REFRESH_SECONDS * 1000);

  const httpServer = createServer(app);
  const realtime = initializeRealtime(httpServer);
  const server = httpServer.listen(env.PORT, () => {
    logger.info(
      { port: env.PORT, websocketPath: "/socket.io" },
      "Campus Guardian API and realtime gateway listening",
    );
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutdown started");
    clearInterval(healthTimer);
    clearInterval(commandTimer);
    await new Promise<void>(resolve => realtime.close(() => resolve()));
    server.close();
    await stopMqtt();
    await mongoose.disconnect();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.fatal({ err }, "Backend failed to start");
  process.exit(1);
});
