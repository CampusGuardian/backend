import mqtt, { type MqttClient } from "mqtt";
import { env } from "../config/env";
import { healthMessageSchema, telemetrySchema } from "../contracts/telemetry";
import { ingestHealth, ingestTelemetry } from "./telemetryService";
import { logger } from "../lib/logger";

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
    const topics = [env.MQTT_TOPIC_ROOT, env.MQTT_HEALTH_TOPIC_ROOT];
    logger.info(
      { topics },
      "MQTT connected; subscribing to telemetry and device status",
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
