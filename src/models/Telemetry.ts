import { Schema, model } from "mongoose";

const telemetrySchema = new Schema(
  {
    schemaVersion: { type: Number, required: true },
    messageId: { type: String, required: true },
    deviceId: { type: String, required: true, index: true },
    masterId: { type: String, required: true },
    nodeType: { type: String, required: true },
    siteId: { type: String, required: true },
    buildingId: { type: String, required: true },
    floorId: { type: String, required: true },
    locationId: { type: String, required: true },
    firmwareVersion: { type: String, required: true },
    protocolVersion: { type: String, default: null },
    sequence: { type: Number, required: true },
    bootId: { type: String, default: null },
    uptimeMs: { type: Number, required: true },
    eventTime: { type: Date, default: null },
    masterReceivedAt: { type: Date, default: null },
    serverReceivedAt: { type: Date, required: true, index: true },
    readings: { type: Schema.Types.Mixed, required: true },
    quality: { type: String, default: "VALID" },
    simulated: { type: Boolean, default: false },
  },
  { versionKey: false },
);

telemetrySchema.index({ deviceId: 1, messageId: 1 }, { unique: true });
telemetrySchema.index({ deviceId: 1, serverReceivedAt: -1 });

export const Telemetry = model("Telemetry", telemetrySchema);
