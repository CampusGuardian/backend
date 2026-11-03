import mqtt, { type MqttClient } from "mqtt";
import { readFileSync } from "node:fs";
import { parseDeviceTopic } from "./mqttTopic";
import { env } from "../config/env";
import { healthMessageSchema, telemetrySchema } from "../contracts/telemetry";
import { ingestHealth, ingestTelemetry } from "./telemetryService";
import { logger } from "../lib/logger";
import { acknowledgementSchema } from "../contracts/configuration";
import { processAcknowledgement, retryPendingCommands } from "./commandService";

let client: MqttClient | undefined;
let connected = false;

export function isMqttConnected() {
  return connected && Boolean(client?.connected);
}

export function startMqtt() {
  client = mqtt.connect(env.MQTT_URL, {
    clientId: env.MQTT_CLIENT_ID,
    protocolVersion: env.MQTT_PROTOCOL_VERSION,
    username: env.MQTT_USERNAME || undefined,
    password: env.MQTT_PASSWORD || undefined,
    ...(env.MQTT_TLS_CA_FILE ? { ca: readFileSync(env.MQTT_TLS_CA_FILE) } : {}),
    rejectUnauthorized: true,
    clean: true,
    reconnectPeriod: 2000,
    connectTimeout: 10000,
  });

  client.on("connect", () => {
    connected = false;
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
      if (err) {
        connected = false;
        logger.error({ err }, "MQTT subscription failed");
      } else {
        connected = true;
        logger.info("MQTT subscriptions established");
      }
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
        const parsedTopic = parseDeviceTopic(topic);
        if (!parsedTopic) {
          logger.warn({ topic }, "Invalid device message topic rejected");
          return;
        }
        if (parsedTopic.kind === "ack") {
          const ack = acknowledgementSchema.parse(raw);
          const result = await processAcknowledgement(ack, {
            masterId: parsedTopic.masterId!,
            siteId: parsedTopic.siteId,
            floorId: parsedTopic.floorId,
          });
          if (!result.accepted)
            logger.warn(
              {
                result,
                masterId: parsedTopic.masterId,
                commandId: ack.commandId,
              },
              "Command acknowledgement rejected",
            );
          return;
        }
        const topicContext = {
          siteId: parsedTopic.siteId,
          floorId: parsedTopic.floorId,
          nodeType: parsedTopic.nodeType!,
          deviceId: parsedTopic.deviceId!,
        };
        if (parsedTopic.kind === "telemetry") {
          const message = telemetrySchema.parse(raw);
          const result = await ingestTelemetry(message, topicContext);
          if (!result.accepted)
            logger.warn(
              { result, deviceId: parsedTopic.deviceId },
              "Telemetry rejected",
            );
        } else {
          const message = healthMessageSchema.parse(raw);
          const result = await ingestHealth(message, topicContext);
          if (!result.accepted)
            logger.warn(
              { result, deviceId: parsedTopic.deviceId },
              "Device health message rejected",
            );
        }
      } catch (err) {
        logger.warn({ err, topic }, "Invalid MQTT device message");
      }
    })();
  });

  client.on("error", (err) => {
    connected = false;
    logger.error({ err }, "MQTT client error");
  });
  client.on("offline", () => {
    connected = false;
    logger.warn("MQTT client offline");
  });
  client.on("close", () => {
    connected = false;
  });
  return client;
}

export async function stopMqtt() {
  if (!client) return;
  connected = false;
  await new Promise<void>((resolve) => client!.end(false, {}, resolve));
  client = undefined;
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
