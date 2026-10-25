import mongoose from "mongoose";
import { app } from "./app";
import { env } from "./config/env";
import { logger } from "./lib/logger";
import { startMqtt, stopMqtt } from "./services/mqttService";

async function main() {
  await mongoose.connect(env.MONGODB_URI);
  logger.info("MongoDB connected");
  startMqtt();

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
