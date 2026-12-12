import crypto from "node:crypto";
import { Device } from "../models/Device";
import { DeviceConfiguration } from "../models/DeviceConfiguration";
import { CommandJob } from "../models/CommandJob";
import { AuditEvent } from "../models/AuditEvent";
import { AppError } from "../lib/errors";
import { publishRealtimeEvent } from "../realtime/events";
import type {
  ConfigurationSettings,
  DeviceAcknowledgement,
} from "../contracts/configuration";
import { publishCommand } from "./mqttService";

const TERMINAL = new Set([
  "COMPLETED",
  "REJECTED",
  "FAILED",
  "ROLLED_BACK",
  "EXPIRED",
  "TIMED_OUT",
  "SUPERSEDED",
]);
const STAGE_ORDER: Record<string, number> = {
  RECEIVED: 1,
  VALIDATED: 2,
  APPLIED: 3,
  TESTED: 4,
  COMPLETED: 5,
  REJECTED: 5,
  FAILED: 5,
  ROLLED_BACK: 5,
  EXPIRED: 5,
};

function supportsFlowCalibration(device: any) {
  return (device.sensors ?? []).some((sensor: any) =>
    String(sensor.sensorType).toLowerCase().includes("flow"),
  );
}

function validateSettings(settings: ConfigurationSettings, device: any) {
  if (
    settings.calibration?.flowPulsesPerLitre !== undefined &&
    !supportsFlowCalibration(device)
  ) {
    throw new AppError(
      422,
      "CAPABILITY_MISMATCH",
      "Flow calibration is not supported by a flow sensor reported for this device",
    );
  }
  if (settings.logLevel === "DEBUG") {
    throw new AppError(
      422,
      "UNSUPPORTED_OPERATION",
      "DEBUG logging is disabled until bounded debug duration and rate limiting are implemented",
    );
  }
  // The current registry schema does not yet carry per-capability configKeys/ranges.
  // Therefore only the explicit v1 baseline keys and conservative generic bounds are accepted here.
}

export async function createConfigurationJob(input: {
  deviceId: string;
  expectedCurrentConfigVersion: number;
  settings: ConfigurationSettings;
  expiresInSeconds: number;
  correlationId?: string;
  actorUserId: string;
  requestId?: string;
}) {
  // Initial commissioning happens while the registry record is CONFIGURING.
  // Requiring ACTIVE here creates a deadlock: CONFIGURING nodes cannot receive
  // their first config command, while activation is supposed to follow its ACK.
  const device = await Device.findOne({
    deviceId: input.deviceId,
    commissioningState: { $in: ["CONFIGURING", "ACTIVE"] },
    deviceRole: "SENSING_NODE",
  }).lean();
  if (!device)
    throw new AppError(
      404,
      "CONFIGURABLE_DEVICE_NOT_FOUND",
      "A CONFIGURING or ACTIVE sensing node was not found",
    );
  if (!device.masterId || !device.siteId || !device.floorId)
    throw new AppError(
      409,
      "DEVICE_ROUTE_INCOMPLETE",
      "Device is missing its approved Master or location routing assignment",
    );
  validateSettings(input.settings, device);

  // Create a version-zero baseline once, then use compare-and-set to prevent concurrent edits
  // from silently overwriting one another.
  try {
    await DeviceConfiguration.updateOne(
      { deviceId: input.deviceId },
      {
        $setOnInsert: {
          deviceId: input.deviceId,
          desiredConfigVersion: device.configVersion ?? 0,
          appliedConfigVersion: device.configVersion ?? 0,
          desiredSettings: {},
          appliedSettings: {},
        },
      },
      { upsert: true },
    );
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
  }
  const current = await DeviceConfiguration.findOne({
    deviceId: input.deviceId,
  });
  if (!current)
    throw new AppError(
      500,
      "CONFIGURATION_STORE_ERROR",
      "Could not initialize device configuration",
    );
  const currentVersion = current.desiredConfigVersion;
  if (currentVersion !== input.expectedCurrentConfigVersion)
    throw new AppError(
      409,
      "CONFIG_VERSION_CONFLICT",
      `Expected config version ${input.expectedCurrentConfigVersion}, current desired version is ${currentVersion}`,
    );

  const nextVersion = currentVersion + 1;
  const now = new Date();
  const commandId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + input.expiresInSeconds * 1000);
  const mergedSettings = {
    ...(current.desiredSettings as any),
    ...input.settings,
    ...(input.settings.calibration
      ? {
          calibration: {
            ...((current.desiredSettings as any)?.calibration ?? {}),
            ...input.settings.calibration,
          },
        }
      : {}),
  };
  if (
    typeof mergedSettings.sampleIntervalMs === "number" &&
    typeof mergedSettings.reportIntervalMs === "number" &&
    mergedSettings.reportIntervalMs < mergedSettings.sampleIntervalMs
  ) {
    throw new AppError(
      422,
      "CONFIG_VALUE_OUT_OF_RANGE",
      "reportIntervalMs must be greater than or equal to the effective sampleIntervalMs",
    );
  }
  const updated = await DeviceConfiguration.findOneAndUpdate(
    { deviceId: input.deviceId, desiredConfigVersion: currentVersion },
    {
      $set: {
        desiredConfigVersion: nextVersion,
        desiredSettings: mergedSettings,
        updatedBy: input.actorUserId,
        updatedAt: now,
      },
    },
    { new: true },
  );
  if (!updated)
    throw new AppError(
      409,
      "CONFIG_VERSION_CONFLICT",
      "Another configuration update was accepted; reload the current version and retry",
    );

  let job: any;
  try {
    job = await CommandJob.create({
      commandId,
      messageId,
      correlationId: input.correlationId ?? null,
      targetDeviceId: input.deviceId,
      masterId: device.masterId,
      siteId: device.siteId,
      floorId: device.floorId,
      requestedBy: input.actorUserId,
      operation: "config.apply",
      expectedCurrentConfigVersion: currentVersion,
      configVersion: nextVersion,
      payload: { settings: input.settings },
      status: "PENDING",
      issuedAt: now,
      expiresAt,
      nextAttemptAt: now,
    });
  } catch (error) {
    await DeviceConfiguration.updateOne(
      { deviceId: input.deviceId, desiredConfigVersion: nextVersion },
      {
        $set: {
          desiredConfigVersion: currentVersion,
          desiredSettings: current.desiredSettings,
          updatedBy: current.updatedBy,
          updatedAt: current.updatedAt,
        },
      },
    );
    throw error;
  }
  await CommandJob.updateMany(
    {
      targetDeviceId: input.deviceId,
      commandId: { $ne: commandId },
      status: { $in: ["PENDING", "SENT", "RECEIVED", "VALIDATED"] },
    },
    { $set: { status: "SUPERSEDED", terminalAt: now } },
  );
  await AuditEvent.create({
    actorUserId: input.actorUserId,
    action: "CONFIGURATION_REQUESTED",
    resourceType: "DEVICE",
    resourceId: input.deviceId,
    before: { configVersion: currentVersion },
    after: { configVersion: nextVersion, settings: mergedSettings, commandId },
    reason: null,
    requestId: input.requestId ?? null,
  });

  try {
    await dispatchJob(job);
  } catch {
    // Durable PENDING job remains eligible for retry; API does not claim delivery.
  }
  return {
    job: await CommandJob.findOne({ commandId }).lean(),
    configuration: await DeviceConfiguration.findOne({
      deviceId: input.deviceId,
    }).lean(),
  };
}

export async function dispatchJob(job: any) {
  if (TERMINAL.has(job.status)) return;
  if (job.expiresAt <= new Date()) {
    await CommandJob.updateOne(
      { commandId: job.commandId, status: { $nin: [...TERMINAL] } },
      {
        $set: {
          status: "EXPIRED",
          terminalAt: new Date(),
          lastErrorCode: "COMMAND_EXPIRED",
        },
      },
    );
    return;
  }
  const envelope = {
    schemaVersion: 1,
    messageType: "command",
    commandId: job.commandId,
    messageId: job.messageId,
    deviceId: job.targetDeviceId,
    issuedAt: job.issuedAt.toISOString(),
    expiresAt: job.expiresAt.toISOString(),
    requestedBy: job.requestedBy,
    ...(job.correlationId ? { correlationId: job.correlationId } : {}),
    operation: job.operation,
    expectedCurrentConfigVersion: job.expectedCurrentConfigVersion,
    configVersion: job.configVersion,
    payload: job.payload,
  };
  await publishCommand(job, envelope);
  await CommandJob.updateOne(
    { commandId: job.commandId },
    {
      $set: {
        status: "SENT",
        lastDispatchedAt: new Date(),
        nextAttemptAt: new Date(Date.now() + 10_000),
      },
      $inc: { dispatchAttempts: 1 },
    },
  );
}

export async function retryPendingCommands() {
  const now = new Date();
  const jobs = await CommandJob.find({
    status: { $in: ["PENDING", "SENT"] },
    nextAttemptAt: { $lte: now },
    expiresAt: { $gt: now },
  })
    .sort({ createdAt: 1 })
    .limit(50)
    .lean();
  for (const job of jobs) {
    try {
      await dispatchJob(job);
    } catch (error) {
      /* retain durable job; next scheduler tick retries */
    }
  }
  await CommandJob.updateMany(
    {
      status: { $in: ["PENDING", "SENT", "RECEIVED", "VALIDATED"] },
      expiresAt: { $lte: now },
    },
    {
      $set: {
        status: "TIMED_OUT",
        terminalAt: now,
        lastErrorCode: "COMMAND_EXPIRED",
      },
    },
  );
}

export async function processAcknowledgement(
  ack: DeviceAcknowledgement,
  topic: { masterId: string; siteId: string; floorId: string },
) {
  const job = await CommandJob.findOne({ commandId: ack.commandId });
  if (!job) return { accepted: false, reason: "UNKNOWN_COMMAND" };
  if (
    job.targetDeviceId !== ack.deviceId ||
    job.masterId !== ack.masterId ||
    job.masterId !== topic.masterId ||
    job.siteId !== topic.siteId ||
    job.floorId !== topic.floorId
  )
    return { accepted: false, reason: "ACK_IDENTITY_MISMATCH" };
  const device = await Device.findOne({
    deviceId: ack.deviceId,
    masterId: ack.masterId,
    siteId: topic.siteId,
    floorId: topic.floorId,
    commissioningState: { $in: ["CONFIGURING", "ACTIVE"] },
  }).lean();
  if (!device)
    return { accepted: false, reason: "DEVICE_NOT_CONFIGURABLE_OR_ROUTING_MISMATCH" };

  if (
    ["APPLIED", "COMPLETED"].includes(ack.stage) &&
    ack.outcome === "SUCCESS" &&
    ack.configVersion !== job.configVersion
  ) {
    return { accepted: false, reason: "CONFIG_VERSION_MISMATCH" };
  }
  // A COMPLETED success ACK is the activation gate for an onboarding node.
  // Do not allow a premature/out-of-order completion to promote the device.
  if (ack.stage === "COMPLETED" && ack.outcome === "SUCCESS") {
    const applied = await DeviceConfiguration.findOne({
      deviceId: ack.deviceId,
      desiredConfigVersion: job.configVersion,
      appliedConfigVersion: job.configVersion,
    }).lean();
    if (!applied)
      return { accepted: false, reason: "CONFIGURATION_NOT_APPLIED" };
  }
  const receivedAt = new Date();
  const alreadySeen = job.acknowledgements.some(
    (entry: any) => entry.messageId === ack.messageId,
  );
  if (alreadySeen)
    return { accepted: true, duplicate: true, status: job.status };
  job.acknowledgements.push({
    messageId: ack.messageId,
    stage: ack.stage,
    outcome: ack.outcome,
    receivedAt,
    configVersion: ack.configVersion ?? null,
    errorCode: ack.errorCode ?? null,
    errorMessage: ack.errorMessage ?? null,
    details: ack.details ?? null,
  });

  const isExpired = job.expiresAt <= receivedAt || TERMINAL.has(job.status);
  const currentStageOrder = STAGE_ORDER[job.status] ?? 0;
  if (
    !isExpired &&
    (STAGE_ORDER[ack.stage] >= currentStageOrder ||
      ["REJECTED", "FAILED", "ROLLED_BACK", "EXPIRED"].includes(ack.stage))
  ) {
    job.status = ack.stage as any;
    if (
      ["COMPLETED", "REJECTED", "FAILED", "ROLLED_BACK", "EXPIRED"].includes(
        ack.stage,
      )
    )
      job.terminalAt = receivedAt;
  }
  job.lastErrorCode = ack.errorCode ?? job.lastErrorCode;
  await job.save();

  if (
    ack.stage === "APPLIED" &&
    ack.outcome === "SUCCESS" &&
    ack.configVersion === job.configVersion &&
    !isExpired
  ) {
    const config = await DeviceConfiguration.findOne({
      deviceId: ack.deviceId,
    });
    if (config && config.desiredConfigVersion === job.configVersion) {
      config.appliedConfigVersion = job.configVersion;
      config.appliedSettings = {
        ...(config.appliedSettings as any),
        ...(job.payload as any).settings,
      };
      await config.save();
      await Device.updateOne(
        { deviceId: ack.deviceId },
        { $set: { configVersion: job.configVersion } },
      );
    }
  }

  let activated = false;
  if (
    ack.stage === "COMPLETED" &&
    ack.outcome === "SUCCESS" &&
    ack.configVersion === job.configVersion &&
    !isExpired
  ) {
    const activation = await Device.updateOne(
      {
        deviceId: ack.deviceId,
        masterId: ack.masterId,
        commissioningState: "CONFIGURING",
        configVersion: job.configVersion,
      },
      {
        $set: {
          commissioningState: "ACTIVE",
          // ONLINE is only asserted after the first authenticated runtime frame.
          status: "UNKNOWN",
          lastHealthReason: "COMMISSIONING_CONFIGURATION_VERIFIED",
        },
      },
    );
    activated = activation.modifiedCount === 1;
    if (activated) {
      await AuditEvent.create({
        actorUserId: job.requestedBy,
        action: "DEVICE_ACTIVATED_AFTER_CONFIGURATION",
        resourceType: "DEVICE",
        resourceId: ack.deviceId,
        before: { commissioningState: "CONFIGURING" },
        after: {
          commissioningState: "ACTIVE",
          configVersion: job.configVersion,
          commandId: job.commandId,
        },
        reason: null,
        requestId: job.commandId,
      });
    }
  }

  await AuditEvent.create({
    actorUserId: job.requestedBy,
    action: `COMMAND_ACK_${ack.stage}`,
    resourceType: "COMMAND",
    resourceId: job.commandId,
    before: null,
    after: {
      deviceId: ack.deviceId,
      stage: ack.stage,
      outcome: ack.outcome,
      configVersion: ack.configVersion ?? null,
      errorCode: ack.errorCode ?? null,
    },
    reason: null,
    requestId: null,
  });
  publishRealtimeEvent(
    "configuration.updated",
    {
      deviceId: ack.deviceId,
      commandId: job.commandId,
      status: job.status,
      acknowledgementStage: ack.stage,
      outcome: ack.outcome,
      appliedConfigVersion: ack.configVersion ?? null,
      errorCode: ack.errorCode ?? null,
      late: isExpired,
    },
    {
      locationId: device.locationId,
      deviceId: ack.deviceId,
      correlationId: job.commandId,
    },
  );
  return { accepted: true, status: job.status, late: isExpired, activated };
}

export async function getDeviceConfiguration(deviceId: string) {
  const config = await DeviceConfiguration.findOne({ deviceId }).lean();
  if (config) return config;
  const device = await Device.findOne({ deviceId }).lean();
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  return {
    deviceId,
    desiredConfigVersion: device.configVersion ?? 0,
    appliedConfigVersion: device.configVersion ?? 0,
    desiredSettings: {},
    appliedSettings: {},
    updatedAt: null,
  };
}
