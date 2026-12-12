import mqtt, { type MqttClient } from "mqtt";
import { readFileSync } from "node:fs";
import { parseDeviceTopic, expoMasterTopic } from "./mqttTopic";
import { env } from "../config/env";
import { logger } from "../lib/logger";
import { acknowledgementSchema } from "../contracts/configuration";
import { processAcknowledgement, retryPendingCommands } from "./commandService";
import { submitDeviceProof } from "./enrollmentService";
import { Device } from "../models/Device";
import { DemoTelemetry } from "../models/DemoTelemetry";
import { DeviceConfiguration } from "../models/DeviceConfiguration";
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
    {
      url: env.MQTT_URL,
      mode: demoAnonymous ? "anonymous-demo" : usesTls ? "tls" : "plaintext",
    },
    demoAnonymous
      ? "Connecting to anonymous plaintext HiveMQ demo listener"
      : "Connecting to MQTT broker",
  );
  client = mqtt.connect(env.MQTT_URL, mqttOptions);

  client.on("connect", () => {
    connected = false;
    const topics = [
      `${env.MQTT_TOPIC_ROOT}/+/masters/+/ack`,
      `${env.MQTT_TOPIC_ROOT}/+/masters/+/discovery`,
      `${env.MQTT_TOPIC_ROOT}/+/masters/+/telemetry`,
      `${env.MQTT_TOPIC_ROOT}/+/masters/+/status`,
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
        const parsedTopic = parseDeviceTopic(topic, env.MQTT_TOPIC_ROOT);
        if (!parsedTopic) {
          logger.warn({ topic }, "Invalid device message topic rejected");
          return;
        }
        if (parsedTopic.kind === "discovery") {
          const event = z
            .object({
              type: z.literal("node.discovered"),
              schemaVersion: z.literal(1),
              masterId: z.string().min(3).max(64),
              deviceId: z.string().min(3).max(64),
              macAddress: z.string().max(24).optional(),
              hardware: z
                .enum(["ESP8266", "ESP32", "ESP32_C3"])
                .default("ESP8266"),
              firmwareVersion: z.string().max(40).optional(),
            })
            .strict()
            .parse(raw);
          if (event.masterId !== parsedTopic.masterId)
            throw new Error("Master identity does not match topic");
          const node = await Device.findOneAndUpdate(
            { deviceId: event.deviceId },
            {
              $set: {
                hardwareFamily: event.hardware,
                deviceRole: "SENSING_NODE",
                nodeType: "ROOM",
                masterId: event.masterId,
                status: "ONLINE",
                lastSeen: new Date(),
                firmwareVersion: event.firmwareVersion ?? null,
                ...(event.macAddress
                  ? { capabilities: [`MAC:${event.macAddress}`] }
                  : {}),
              },
              $setOnInsert: {
                commissioningState: "UNCLAIMED",
                configVersion: 0,
              },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true },
          );
          logger.info(
            { deviceId: node.deviceId, masterId: event.masterId },
            "Expo node discovery registered",
          );
          return;
        }
        if (parsedTopic.kind === "telemetry") {
          const event = z
            .object({
              type: z.literal("node.telemetry"),
              schemaVersion: z.literal(1),
              masterId: z.string().min(3).max(64),
              deviceId: z.string().min(3).max(64),
              profile: z.enum(["ROOM", "WATER"]),
              siteId: z.string().min(1),
              buildingId: z.string().min(1),
              floorId: z.string().min(1),
              locationId: z.string().min(1),
              sequence: z.number().int().min(0),
              readings: z.record(
                z.union([z.number(), z.string(), z.boolean(), z.null()]),
              ),
            })
            .strict()
            .parse(raw);

          if (
            ("masterId" in parsedTopic &&
              event.masterId !== parsedTopic.masterId) ||
            event.siteId !== parsedTopic.siteId
          ) {
            throw new Error("Telemetry routing identity mismatch");
          }

          const node = await Device.findOne({
            deviceId: event.deviceId,
            masterId: event.masterId,
          });
          if (!node)
            throw new Error("Telemetry from undiscovered node rejected");
          const receivedAt = new Date();
          await DemoTelemetry.create({
            deviceId: event.deviceId,
            masterId: event.masterId,
            profile: event.profile,
            sequence: event.sequence,
            readings: event.readings,
            receivedAt,
          });
          node.status = "ONLINE";
          node.lastSeen = receivedAt;
          node.siteId = event.siteId;
          node.buildingId = event.buildingId;
          node.floorId = event.floorId;
          node.locationId = event.locationId;
          node.nodeType = event.profile;
          node.latestTelemetry = {
            ...event.readings,
            sequence: event.sequence,
            receivedAt,
          };
          await node.save();
          logger.info(
            { deviceId: event.deviceId, profile: event.profile },
            "Expo telemetry accepted",
          );
          return;
        }
        if (parsedTopic.kind === "status") {
          const event = z
            .object({
              type: z.literal("master.status"),
              schemaVersion: z.literal(1),
              masterId: z.string(),
              status: z.string().optional(),
            })
            .parse(raw);
          if (
            !("masterId" in parsedTopic) ||
            event.masterId !== parsedTopic.masterId
          ) {
            throw new Error("Master identity mismatch");
          }
          logger.info(
            { masterId: event.masterId, status: event.status },
            "Expo Master status received",
          );
          return;
        }
        if (parsedTopic.kind === "ack") {
          if (raw?.type === "node.configure.result") {
            const ack = z
              .object({
                type: z.literal("node.configure.result"),
                commandId: z.string().min(1),
                deviceId: z.string(),
                configVersion: z.number().int().min(1),
                success: z.boolean(),
                message: z.string().max(240).optional(),
              })
              .strict()
              .parse(raw);
            const device = await Device.findOne({
              deviceId: ack.deviceId,
              masterId: parsedTopic.masterId,
              configVersion: ack.configVersion,
            });
            const config = await DeviceConfiguration.findOne({
              deviceId: ack.deviceId,
              desiredConfigVersion: ack.configVersion,
            });
            if (!device || !config)
              throw new Error(
                "No matching pending configuration for acknowledgement",
              );
            if (ack.success) {
              config.appliedConfigVersion = ack.configVersion;
              config.appliedSettings = config.desiredSettings;
              device.commissioningState = "ACTIVE";
              device.status = "ONLINE";
            } else {
              device.commissioningState = "UNCLAIMED";
            }
            await Promise.all([config.save(), device.save()]);
            logger.info(
              {
                deviceId: ack.deviceId,
                success: ack.success,
                configVersion: ack.configVersion,
              },
              "Expo commissioning result processed",
            );
            return;
          }
          const ack = acknowledgementSchema.parse(raw);
          const result = await processAcknowledgement(ack, {
            masterId: parsedTopic.masterId,
            siteId: parsedTopic.siteId,
            floorId: parsedTopic.floorId ?? "",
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
            floorId: parsedTopic.floorId ?? "",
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
            floorId: parsedTopic.floorId ?? "",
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
  await new Promise<void>((resolve) => client!.end(false, {}, () => resolve()));
  client = undefined;
}

export async function publishExpoCommissioningCommand(input: {
  siteId: string;
  masterId: string;
  envelope: Record<string, unknown>;
}) {
  const topic = expoMasterTopic(
    input.siteId,
    input.masterId,
    "command",
    env.MQTT_TOPIC_ROOT,
  );
  await publishJson(topic, input.envelope);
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
