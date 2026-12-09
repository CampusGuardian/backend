import { Schema, model } from "mongoose";

const demoTelemetrySchema = new Schema({
  deviceId: { type: String, required: true, index: true },
  masterId: { type: String, default: null, index: true },
  profile: { type: String, enum: ["ROOM", "WATER", "LAUNDRY", "UNKNOWN"], default: "UNKNOWN" },
  readings: { type: Schema.Types.Mixed, required: true },
  sequence: { type: Number, default: 0 },
  receivedAt: { type: Date, default: Date.now, index: true },
}, { versionKey: false });

demoTelemetrySchema.index({ deviceId: 1, receivedAt: -1 });
export const DemoTelemetry = model("DemoTelemetry", demoTelemetrySchema);
