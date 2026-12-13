import mongoose from "mongoose";
import { createServer } from "node:http";
import { initializeRealtime } from "./realtime/socket";
import { app } from "./app";
import { env } from "./config/env";
import { logger } from "./lib/logger";
import { startMqtt, stopMqtt } from "./services/mqttService";
import { refreshDeviceHealth } from "./services/deviceHealthService";
import { Device } from "./models/Device";
import { DemoTelemetry } from "./models/DemoTelemetry";
import { Telemetry } from "./models/Telemetry";
import { DeviceHealthEvent } from "./models/DeviceHealthEvent";
import { DeviceConfiguration } from "./models/DeviceConfiguration";
import { CommandJob } from "./models/CommandJob";
import { Incident } from "./models/Incident";
import { MaintenanceTicket } from "./models/MaintenanceTicket";
import { DeviceCredential } from "./models/DeviceCredential";
import { DeviceClaim } from "./models/DeviceClaim";
import { EnrollmentSession } from "./models/EnrollmentSession";
import { EnrollmentRecord } from "./models/EnrollmentRecord";
import { MasterRequestNonce } from "./models/MasterRequestNonce";
import { EnrollmentMqttReceipt } from "./models/EnrollmentMqttReceipt";
import { DeviceRuntimeFrame } from "./models/DeviceRuntimeFrame";
import { MasterBrokerCredential } from "./models/MasterBrokerCredential";
import { retryPendingCommands } from "./services/commandService";
import { AuditEvent } from "./models/AuditEvent";
import { Notification } from "./models/Notification";
import { AuthSession } from "./models/AuthSession";
import { AccountInvitation } from "./models/AccountInvitation";

async function main() {
  await mongoose.connect(env.MONGODB_URI);
  logger.info("MongoDB connected");
  // Ensure unique identity/sequence indexes exist before accepting MQTT traffic.
  await Promise.all([
    Device.init(),
    DemoTelemetry.init(),
    DeviceCredential.init(),
    DeviceClaim.init(),
    EnrollmentSession.init(),
    EnrollmentRecord.init(),
    MasterRequestNonce.init(),
    EnrollmentMqttReceipt.init(),
    DeviceRuntimeFrame.init(),
    MasterBrokerCredential.init(),
    Telemetry.init(),
    DeviceHealthEvent.init(),
    DeviceConfiguration.init(),
    CommandJob.init(),
    Incident.init(),
    MaintenanceTicket.init(),
    AuditEvent.init(),
    Notification.init(),
    AuthSession.init(),
    AccountInvitation.init(),
  ]);
  logger.info("Core, audit, account and notification indexes ready");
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
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(env.PORT, () => {
      httpServer.removeListener("error", reject);
      logger.info(
        { port: env.PORT, websocketPath: "/socket.io" },
        "Campus Guardian API and realtime gateway listening",
      );
      resolve();
    });
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutdown started");
    clearInterval(healthTimer);
    clearInterval(commandTimer);
    await new Promise<void>((resolve) => realtime.close(() => resolve()));
    await stopMqtt();
    await mongoose.disconnect();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch(async (err) => {
  const message =
    err instanceof Error
      ? err.message.replace(
          /(mongodb(?:\+srv)?:\/\/[^:\s]+:)[^@\s]+@/gi,
          "$1[REDACTED]@",
        )
      : "Unknown startup failure";
  logger.fatal({ message }, "Backend failed to start");
  await stopMqtt().catch(() => undefined);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
