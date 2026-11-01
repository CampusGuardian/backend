import { Schema, model } from "mongoose";

const deviceConfigurationSchema = new Schema(
  {
    deviceId: { type: String, required: true, unique: true, index: true },
    desiredConfigVersion: { type: Number, required: true, default: 0 },
    appliedConfigVersion: { type: Number, required: true, default: 0 },
    desiredSettings: { type: Schema.Types.Mixed, required: true, default: {} },
    appliedSettings: { type: Schema.Types.Mixed, required: true, default: {} },
    updatedBy: { type: String, default: null },
    updatedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, minimize: false },
);

deviceConfigurationSchema.index(
  { deviceId: 1, desiredConfigVersion: 1 },
  { unique: true },
);
export const DeviceConfiguration = model(
  "DeviceConfiguration",
  deviceConfigurationSchema,
);
