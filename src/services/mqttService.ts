import mqtt, { type MqttClient } from "mqtt";
import { env } from "../config/env";
import { healthMessageSchema, telemetrySchema } from "../contracts/telemetry";
import { ingestHealth, ingestTelemetry } from "./telemetryService";
import { logger } from "../lib/logger";
import { acknowledgementSchema } from "../contracts/configuration";
import { processAcknowledgement, retryPendingCommands } from "./commandService";

let client: MqttClient | undefined;

export function startMqtt() {
  client = mqtt.connect(env.MQTT_URL, {
    clientId: env.MQTT_CLIENT_ID,
    protocolVersion: env.MQTT_PROTOCOL_VERSION,
    username: env.MQTT_USERNAME || undefined,
    password: env.MQTT_PASSWORD || undefined,
    clean: true,
    reconnectPeriod: 2000,
    connectTimeout: 10000,
  });

  client.on("connect", () => {
    const topics = [
      env.MQTT_TOPIC_ROOT,
      env.MQTT_HEALTH_TOPIC_ROOT,
      "cg/v1/+/+/masters/+/ack",
    ];
    logger.info(
      { topics },
      "MQTT connected; subscribing to telemetry, device status and command acknowledgements",
    );
    void retryPendingCommands().catch((err) =>
      logger.error({ err }, "Pending command dispatch failed"),
    );
    client?.subscribe(topics, { qos: 1 }, (err) => {
      if (err) logger.error({ err }, "MQTT subscription failed");
    });
  });

  client.on("message", (topic, payload) => {
    void (async () => {
      if (payload.length > 16 * 1024) {
        logger.warn(
          { topic, bytes: payload.length },
          "Oversized MQTT payload rejected",
        );
        return;
      }
      try {
        const raw = JSON.parse(payload.toString("utf8"));
        const parts = topic.split("/");
        if (
          parts.length === 7 &&
          parts[0] === "cg" &&
          parts[1] === "v1" &&
          parts[4] === "masters" &&
          parts[6] === "ack"
        ) {
          const [, , siteId, floorId, , masterId] = parts;
          const ack = acknowledgementSchema.parse(raw);
          const result = await processAcknowledgement(ack, {
            masterId,
            siteId,
            floorId,
          });
          if (!result.accepted)
            logger.warn(
              { result, masterId, commandId: ack.commandId },
              "Command acknowledgement rejected",
            );
          return;
        }
        if (
          parts.length !== 6 ||
          parts[0] !== "cg" ||
          !["telemetry", "status"].includes(parts[5])
        ) {
          logger.warn({ topic }, "Invalid device message topic rejected");
          return;
        }
        const [, siteId, floorId, nodeType, deviceId, channel] = parts;
        const topicContext = { siteId, floorId, nodeType, deviceId };
        if (channel === "telemetry") {
          const message = telemetrySchema.parse(raw);
          const result = await ingestTelemetry(message, topicContext);
          if (!result.accepted)
            logger.warn({ result, deviceId }, "Telemetry rejected");
        } else {
          const message = healthMessageSchema.parse(raw);
          const result = await ingestHealth(message, topicContext);
          if (!result.accepted)
            logger.warn({ result, deviceId }, "Device health message rejected");
        }
      } catch (err) {
        logger.warn({ err, topic }, "Invalid MQTT device message");
      }
    })();
  });

  client.on("error", (err) => logger.error({ err }, "MQTT client error"));
  client.on("offline", () => logger.warn("MQTT client offline"));
  return client;
}

export async function stopMqtt() {
  if (!client) return;
  await new Promise<void>((resolve, reject) =>
    client!.end(false, {}, (error) => {
      if (error) reject(error);
      else resolve();
    }),
  );
}

export async function publishCommand(
  job: { siteId: string; floorId: string; masterId: string },
  envelope: Record<string, unknown>,
) {
  if (!client || !client.connected)
    throw new Error("MQTT broker is not connected");
  const topic = `cg/v1/${job.siteId}/${job.floorId}/masters/${job.masterId}/command`;
  await new Promise<void>((resolve, reject) => {
    client!.publish(
      topic,
      JSON.stringify(envelope),
      { qos: 1, retain: false },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}
