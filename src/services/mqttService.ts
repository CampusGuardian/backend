import mqtt, { type MqttClient } from "mqtt";
import { readFileSync } from "node:fs";
import { parseDeviceTopic } from "./mqttTopic";
import { env } from "../config/env";
import { healthMessageSchema, telemetrySchema } from "../contracts/telemetry";
import { ingestHealth, ingestTelemetry } from "./telemetryService";
import { logger } from "../lib/logger";
import { acknowledgementSchema } from "../contracts/configuration";
import { processAcknowledgement, retryPendingCommands } from "./commandService";
import { submitDeviceProof } from "./enrollmentService";
import { Device } from "../models/Device";
import { DeviceCredential } from "../models/DeviceCredential";
import { z } from "zod";
import { enrollmentCommandTopic } from "./mqttTopic";
import { EnrollmentMqttReceipt } from "../models/EnrollmentMqttReceipt";
import { AppError } from "../lib/errors";
import { ingestAuthenticatedRuntimeFrame } from "./runtimeFrameService";

let client: MqttClient | undefined;
let connected = false;

export function isMqttConnected() {
  return connected && Boolean(client?.connected);
}

const runtimeFrameEventSchema = z
  .object({
    schemaVersion: z.literal(1),
    messageType: z.literal("runtime.frame"),
    messageId: z
      .string()
      .min(8)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
    deviceId: z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
    masterId: z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
    keyVersion: z.number().int().min(1),
    frame: z
      .string()
      .length(147)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();

const enrollmentProofEventSchema = z
  .object({
    schemaVersion: z.literal(1),
    messageType: z.literal("enrollment.proof"),
    messageId: z.string().uuid(),
    sessionId: z.string().uuid(),
    deviceId: z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
    protocolVersion: z.literal("CG-ENROLLMENT-HMAC-SHA256-V1"),
    challenge: z
      .string()
      .length(43)
      .regex(/^[A-Za-z0-9_-]{43}$/),
    proof: z
      .string()
      .length(43)
      .regex(/^[A-Za-z0-9_-]{43}$/),
    keyVersion: z.number().int().min(1),
  })
  .strict();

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
      "cg/v1/+/+/masters/+/enrollment/event",
      "cg/v1/+/+/masters/+/runtime/event",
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
            masterId: parsedTopic.masterId,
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
        if (parsedTopic.kind === "runtime-event") {
          const event = runtimeFrameEventSchema.parse(raw);
          const result = await ingestAuthenticatedRuntimeFrame(event, {
            siteId: parsedTopic.siteId,
            floorId: parsedTopic.floorId,
            masterId: parsedTopic.masterId,
          });
          if (!result.accepted)
            logger.warn(
              {
                result,
                masterId: parsedTopic.masterId,
                deviceId: event.deviceId,
              },
              "Authenticated runtime frame rejected",
            );
          else
            logger.info(
              {
                result,
                masterId: parsedTopic.masterId,
                deviceId: event.deviceId,
              },
              "Authenticated runtime frame accepted",
            );
          return;
        }
        if (parsedTopic.kind === "enrollment-event") {
          const event = enrollmentProofEventSchema.parse(raw);
          const master = await Device.findOne({
            deviceId: parsedTopic.masterId,
            deviceRole: "MASTER",
            commissioningState: "ACTIVE",
            siteId: parsedTopic.siteId,
            floorId: parsedTopic.floorId,
          }).lean();
          const masterCredential = await DeviceCredential.exists({
            deviceId: parsedTopic.masterId,
            status: "ACTIVE",
          });
          if (!master || !masterCredential) {
            logger.warn(
              { masterId: parsedTopic.masterId, sessionId: event.sessionId },
              "Enrollment event from inactive or incorrectly scoped Master rejected",
            );
            return;
          }
          const receiptExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
          let receipt: any;
          try {
            receipt = await EnrollmentMqttReceipt.create({
              masterId: parsedTopic.masterId,
              messageId: event.messageId,
              sessionId: event.sessionId,
              deviceId: event.deviceId,
              status: "PROCESSING",
              expiresAt: receiptExpiry,
            });
          } catch (error: any) {
            if (error?.code !== 11000) throw error;
            const prior = await EnrollmentMqttReceipt.findOne({
              masterId: parsedTopic.masterId,
              messageId: event.messageId,
            });
            const staleProcessing =
              prior?.status === "PROCESSING" &&
              prior.updatedAt < new Date(Date.now() - 30_000);
            if (
              !prior ||
              (prior.status !== "RETRYABLE_FAILURE" && !staleProcessing)
            ) {
              logger.info(
                {
                  masterId: parsedTopic.masterId,
                  messageId: event.messageId,
                  receiptStatus: prior?.status ?? "UNKNOWN",
                },
                "Duplicate enrollment proof event ignored",
              );
              return;
            }
            receipt = await EnrollmentMqttReceipt.findOneAndUpdate(
              {
                masterId: parsedTopic.masterId,
                messageId: event.messageId,
                status: prior.status,
                ...(staleProcessing
                  ? { updatedAt: { $lt: new Date(Date.now() - 30_000) } }
                  : {}),
              },
              { $set: { status: "PROCESSING", failureCode: null } },
              { new: true },
            );
            if (!receipt) return;
          }
          try {
            const result = await submitDeviceProof(
              event.sessionId,
              parsedTopic.masterId,
              event,
              event.messageId,
            );
            await EnrollmentMqttReceipt.updateOne(
              { _id: receipt._id, status: "PROCESSING" },
              { $set: { status: "PROCESSED" } },
            );
            logger.info(
              {
                masterId: parsedTopic.masterId,
                sessionId: event.sessionId,
                deviceId: event.deviceId,
                status: result.status,
              },
              "Master enrollment proof processed",
            );
          } catch (error) {
            const terminal = error instanceof AppError && error.status < 500;
            await EnrollmentMqttReceipt.updateOne(
              { _id: receipt._id, status: "PROCESSING" },
              {
                $set: {
                  status: terminal ? "REJECTED" : "RETRYABLE_FAILURE",
                  failureCode:
                    error instanceof AppError ? error.code : "INTERNAL_ERROR",
                },
              },
            );
            throw error;
          }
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
  await new Promise<void>((resolve) =>
    client!.end(false, {}, () => resolve()),
  );
  client = undefined;
}

export async function publishCommand(
  job: { siteId: string; floorId: string; masterId: string },
  envelope: Record<string, unknown>,
) {
  if (!client || !client.connected)
    throw new Error("MQTT broker is not connected");
  const topic = `cg/v1/${job.siteId}/${job.floorId}/masters/${job.masterId}/command`;
  await publishJson(topic, envelope);
}

export async function publishEnrollmentChallenge(
  master: { siteId?: string | null; floorId?: string | null; deviceId: string },
  envelope: Record<string, unknown>,
) {
  if (!master.siteId || !master.floorId)
    throw new Error("Master is missing site/floor routing assignment");
  const topic = enrollmentCommandTopic(
    master.siteId,
    master.floorId,
    master.deviceId,
  );
  await publishJson(topic, envelope);
}

async function publishJson(topic: string, envelope: Record<string, unknown>) {
  if (!client || !client.connected)
    throw new Error("MQTT broker is not connected");
  await new Promise<void>((resolve, reject) => {
    client!.publish(
      topic,
      JSON.stringify(envelope),
      { qos: 1, retain: false },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}
