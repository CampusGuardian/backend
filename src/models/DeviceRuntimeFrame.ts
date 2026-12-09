import { Schema, model } from "mongoose";

const deviceRuntimeFrameSchema = new Schema(
  {
    deviceId: { type: String, required: true },
    masterId: { type: String, required: true },
    keyVersion: { type: Number, required: true },
    bootCounter: { type: Number, required: true },
    bootId: { type: String, required: true },
    sequence: { type: Number, required: true },
    uptimeMs: { type: Number, required: true },
    packetType: {
      type: String,
      enum: ["heartbeat", "telemetry"],
      required: true,
    },
    values: { type: [Number], required: true },
    frameDigest: { type: String, required: true },
    serverReceivedAt: { type: Date, required: true },
  },
  { versionKey: false },
);

deviceRuntimeFrameSchema.index(
  { deviceId: 1, bootCounter: 1, sequence: 1 },
  { unique: true, name: "uniq_authenticated_runtime_sequence" },
);
deviceRuntimeFrameSchema.index(
  { deviceId: 1, frameDigest: 1 },
  { unique: true, name: "uniq_authenticated_runtime_frame" },
);
deviceRuntimeFrameSchema.index({ masterId: 1, serverReceivedAt: -1 });
export const DeviceRuntimeFrame = model(
  "DeviceRuntimeFrame",
  deviceRuntimeFrameSchema,
);
