import { Schema, model } from "mongoose";

const deviceHealthEventSchema = new Schema(
  {
    schemaVersion: { type: Number, required: true },
    messageType: { type: String, enum: ["health"], required: true },
    messageId: { type: String, required: true },
    deviceId: { type: String, required: true },
    masterId: { type: String, required: true },
    bootId: { type: String, required: true },
    sequence: { type: Number, required: true },
    uptimeMs: { type: Number, required: true },
    firmwareVersion: { type: String, required: true },
    protocolVersion: { type: String, required: true },
    configVersion: { type: Number, required: true },
    health: { type: Schema.Types.Mixed, required: true },
    masterReceivedAt: { type: Date, default: null },
    serverReceivedAt: { type: Date, required: true },
    ordering: { type: String, enum: ["CURRENT", "DELAYED"], required: true },
  },
  { versionKey: false },
);

deviceHealthEventSchema.index(
  { deviceId: 1, messageId: 1 },
  { unique: true, name: "uniq_health_device_message" },
);
deviceHealthEventSchema.index(
  { deviceId: 1, bootId: 1, sequence: 1 },
  {
    unique: true,
    name: "uniq_health_device_boot_sequence",
    partialFilterExpression: { bootId: { $type: "string" } },
  },
);
deviceHealthEventSchema.index({ deviceId: 1, serverReceivedAt: -1 });

export const DeviceHealthEvent = model(
  "DeviceHealthEvent",
  deviceHealthEventSchema,
);
