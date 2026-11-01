import { Schema, model } from "mongoose";

const telemetrySchema = new Schema(
  {
    schemaVersion: { type: Number, required: true },
    messageType: { type: String, enum: ["telemetry"], required: true },
    messageId: { type: String, required: true },
    deviceId: { type: String, required: true },
    masterId: { type: String, required: true },
    nodeType: { type: String, required: true },
    siteId: { type: String, required: true },
    buildingId: { type: String, required: true },
    floorId: { type: String, required: true },
    locationId: { type: String, required: true },
    firmwareVersion: { type: String, required: true },
    protocolVersion: { type: String, required: true },
    configVersion: { type: Number, required: true },
    sequence: { type: Number, required: true },
    bootId: { type: String, required: true },
    uptimeMs: { type: Number, required: true },
    eventTime: { type: Date, default: null },
    masterReceivedAt: { type: Date, default: null },
    serverReceivedAt: { type: Date, required: true },
    readings: { type: Schema.Types.Mixed, required: true },
    sensorStates: { type: Schema.Types.Mixed, required: true },
    ordering: { type: String, enum: ["CURRENT", "DELAYED"], required: true },
  },
  { versionKey: false },
);

telemetrySchema.index(
  { deviceId: 1, messageId: 1 },
  { unique: true, name: "uniq_device_message" },
);
telemetrySchema.index(
  { deviceId: 1, bootId: 1, sequence: 1 },
  {
    unique: true,
    name: "uniq_device_boot_sequence",
    partialFilterExpression: { bootId: { $type: "string" } },
  },
);
telemetrySchema.index({ deviceId: 1, serverReceivedAt: -1 });
telemetrySchema.index({ locationId: 1, serverReceivedAt: -1 });

export const Telemetry = model("Telemetry", telemetrySchema);
