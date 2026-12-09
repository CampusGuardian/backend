import mqtt, { type MqttClient } from "mqtt";
import { readFileSync } from "node:fs";
import { parseDeviceTopic } from "./mqttTopic";
import { env } from "../config/env";
import { logger } from "../lib/logger";
import { acknowledgementSchema } from "../contracts/configuration";
import { processAcknowledgement, retryPendingCommands } from "./commandService";
import { submitDeviceProof } from "./enrollmentService";
import { Device } from "../models/Device";
import { DeviceCredential } from "../models/DeviceCredential";
import { MasterBrokerCredential } from "../models/MasterBrokerCredential";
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
  const usesTls = env.MQTT_URL.startsWith("mqtts://");
  const demoAnonymous = env.EXPO_DEMO_MODE && !usesTls;
  const mqttOptions = {
    clientId: env.MQTT_CLIENT_ID,
    protocolVersion: env.MQTT_PROTOCOL_VERSION,
    // HiveMQ demo listener intentionally accepts anonymous clients. API routes
    // remain protected by JWT authentication; MQTT is restricted to the demo LAN.
    ...(demoAnonymous
      ? {}
      : {
          username: env.MQTT_USERNAME || undefined,
          password: env.MQTT_PASSWORD || undefined,
        }),
    ...(usesTls
      ? {
          ...(env.MQTT_TLS_CA_FILE
            ? { ca: readFileSync(env.MQTT_TLS_CA_FILE) }
            : {}),
          rejectUnauthorized: true,
        }
      : {}),
    clean: true,
    reconnectPeriod: 2000,
    connectTimeout: 10000,
  };
  logger.info(
    { url: env.MQTT_URL, mode: demoAnonymous ? "anonymous-demo" : usesTls ? "tls" : "plaintext" },
    demoAnonymous
      ? "Connecting to anonymous plaintext HiveMQ demo listener"
      : "Connecting to MQTT broker",
  );
  client = mqtt.connect(env.MQTT_URL, mqttOptions);

  client.on("connect", () => {
    connected = false;
    const topics = [
      "cg/v1/+/+/masters/+/ack",
      "cg/v1/+/+/masters/+/enrollment/event",
      "cg/v1/+/+/masters/+/runtime/event",
    ];
    logger.info(
      { topics },
      "MQTT connected; subscribing to Master acknowledgements, enrollment events and authenticated runtime frames",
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
        void publishAllMasterQuarantineSnapshots().catch((err) =>
          logger.error(
            { err },
            "Initial Master quarantine snapshot synchronization failed",
          ),
        );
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
            $or: [
              { acceptUntil: null },
              { acceptUntil: { $exists: false } },
              { acceptUntil: { $gt: new Date() } },
            ],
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
        if (parsedTopic.kind === "telemetry" || parsedTopic.kind === "status") {
          logger.warn(
            { topic },
            "Legacy unauthenticated telemetry/status topic is not subscribed or accepted",
          );
          return;
        }
        logger.warn({ topic }, "Unsupported MQTT topic kind rejected");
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

async function publishAllMasterQuarantineSnapshots() {
  const masters = await Device.find({
    deviceRole: "MASTER",
    commissioningState: "ACTIVE",
  })
    .select("deviceId")
    .lean();
  for (const master of masters) {
    try {
      await publishMasterQuarantineSnapshot(master.deviceId);
    } catch (err) {
      logger.warn(
        { err, masterId: master.deviceId },
        "Master quarantine snapshot could not be synchronized",
      );
    }
  }
}

export async function publishMasterQuarantineSnapshot(masterId: string) {
  if (!client || !client.connected)
    throw new Error("MQTT broker is not connected");
  const master = await Device.findOne({
    deviceId: masterId,
    deviceRole: "MASTER",
    siteId: { $type: "string" },
    floorId: { $type: "string" },
  })
    .select("deviceId siteId floorId commissioningState")
    .lean();
  if (!master || !master.siteId || !master.floorId)
    throw new Error("Master routing assignment is unavailable");
  const brokerCredential = await MasterBrokerCredential.exists({
    masterId,
    status: "ACTIVE",
  });
  if (!brokerCredential || master.commissioningState !== "ACTIVE")
    throw new Error("Master is not authorized to receive quarantine snapshots");
  const quarantined = await Device.find({
    masterId,
    commissioningState: { $in: ["QUARANTINED", "RETIRED"] },
  })
    .select("deviceId")
    .lean();
  if (quarantined.length > 64)
    throw new Error(
      "Quarantine snapshot exceeds the Master firmware capacity of 64 devices",
    );
  const topic = `cg/v1/${master.siteId}/${master.floorId}/masters/${masterId}/command`;
  await publishJson(
    topic,
    {
      schemaVersion: 1,
      commandType: "device.quarantine.snapshot",
      generatedAt: new Date().toISOString(),
      deviceIds: quarantined.map((d) => d.deviceId).sort(),
    },
    true,
  );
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

async function publishJson(
  topic: string,
  envelope: Record<string, unknown>,
  retain = false,
) {
  if (!client || !client.connected)
    throw new Error("MQTT broker is not connected");
  await new Promise<void>((resolve, reject) => {
    client!.publish(
      topic,
      JSON.stringify(envelope),
      { qos: 1, retain },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}
