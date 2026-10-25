import mqtt, { type MqttClient } from "mqtt";
import { env } from "../config/env";
import { telemetrySchema } from "../contracts/telemetry";
import { ingestTelemetry } from "./telemetryService";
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
    connectTimeout: 10000
  });

  client.on("connect", () => {
    logger.info({ topic: env.MQTT_TOPIC_ROOT }, "MQTT connected");
    client?.subscribe(env.MQTT_TOPIC_ROOT, { qos: 1 }, (err) => {
      if (err) logger.error({ err }, "MQTT subscription failed");
    });
  });

  client.on("message", (topic, payload) => {
    void (async () => {
      if (payload.length > 16 * 1024) {
        logger.warn({ topic, bytes: payload.length }, "Oversized MQTT payload rejected");
        return;
      }
      try {
        const raw = JSON.parse(payload.toString("utf8"));
        const message = telemetrySchema.parse(raw);
        // Topic/payload binding check: cg/{site}/{floor}/{nodeType}/{deviceId}/telemetry
        const parts = topic.split("/");
        if (parts.length !== 6 || parts[0] !== "cg" || parts[5] !== "telemetry") {
          logger.warn({ topic }, "Invalid telemetry topic rejected");
          return;
        }
        const [, siteId, floorId, nodeType, deviceId] = parts;
        if (siteId !== message.siteId || floorId !== message.floorId ||
            nodeType.toUpperCase() !== message.nodeType || deviceId !== message.deviceId) {
          logger.warn({ topic, deviceId: message.deviceId }, "Topic/payload mismatch rejected");
          return;
        }
        const result = await ingestTelemetry(message);
        if (!result.accepted) logger.warn({ result, deviceId: message.deviceId }, "Telemetry rejected");
      } catch (err) {
        logger.warn({ err, topic }, "Invalid MQTT telemetry message");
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
    client!.end(false, {}, (err) => (err ? reject(err) : resolve()))
  );
}
