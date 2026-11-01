import { z } from "zod";

const settingsSchema = z
  .object({
    sampleIntervalMs: z.number().int().min(250).max(300_000).optional(),
    reportIntervalMs: z.number().int().min(500).max(900_000).optional(),
    logLevel: z.enum(["ERROR", "WARN", "INFO", "DEBUG"]).optional(),
    calibration: z
      .object({
        flowPulsesPerLitre: z.number().finite().min(1).max(100_000).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (value) => Object.keys(value).length > 0,
    "At least one setting must be provided",
  );

export const createConfigurationJobSchema = z
  .object({
    expectedCurrentConfigVersion: z.number().int().min(0),
    settings: settingsSchema,
    expiresInSeconds: z.number().int().min(15).max(600).default(120),
    correlationId: z.string().min(1).max(100).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.settings.sampleIntervalMs !== undefined &&
      value.settings.reportIntervalMs !== undefined &&
      value.settings.reportIntervalMs < value.settings.sampleIntervalMs
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["settings", "reportIntervalMs"],
        message:
          "reportIntervalMs must be greater than or equal to sampleIntervalMs",
      });
    }
  });

export const acknowledgementSchema = z
  .object({
    schemaVersion: z.literal(1),
    messageType: z.literal("ack"),
    messageId: z.string().min(1).max(100),
    commandId: z.string().uuid(),
    deviceId: z.string().min(3).max(64),
    masterId: z.string().min(3).max(64),
    bootId: z.string().min(1).max(100),
    stage: z.enum([
      "RECEIVED",
      "VALIDATED",
      "APPLIED",
      "TESTED",
      "COMPLETED",
      "REJECTED",
      "FAILED",
      "ROLLED_BACK",
      "EXPIRED",
    ]),
    outcome: z.enum(["IN_PROGRESS", "SUCCESS", "REJECTED", "FAILURE"]),
    configVersion: z.number().int().min(0).nullable().optional(),
    errorCode: z.string().max(64).nullable().optional(),
    errorMessage: z.string().max(300).nullable().optional(),
    details: z.record(z.unknown()).nullable().optional(),
    eventTime: z.string().datetime().nullable().optional(),
    uptimeMs: z.number().int().min(0).optional(),
  })
  .strict();

export type ConfigurationSettings = z.infer<typeof settingsSchema>;
export type DeviceAcknowledgement = z.infer<typeof acknowledgementSchema>;
