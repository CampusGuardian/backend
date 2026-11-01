import mongoose from "mongoose";
import { app } from "./app";
import { env } from "./config/env";
import { logger } from "./lib/logger";
import { startMqtt, stopMqtt } from "./services/mqttService";
import { refreshDeviceHealth } from "./services/deviceHealthService";
import { Device } from "./models/Device";
import { Telemetry } from "./models/Telemetry";
import { DeviceHealthEvent } from "./models/DeviceHealthEvent";

async function main() {
  await mongoose.connect(env.MONGODB_URI);
  logger.info("MongoDB connected");

  await Promise.all([
    Device.init(),
    Telemetry.init(),
    DeviceHealthEvent.init(),
  ]);
  logger.info("Core device and telemetry indexes ready");
  startMqtt();
  const healthTimer = setInterval(() => {
    void refreshDeviceHealth(
      env.DEVICE_STALE_AFTER_SECONDS,
      env.DEVICE_OFFLINE_AFTER_SECONDS,
    ).catch((err) => logger.error({ err }, "Device health refresh failed"));
  }, env.DEVICE_HEALTH_REFRESH_SECONDS * 1000);

  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT }, "Campus Guardian API listening");
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutdown started");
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
