import { Schema, model } from "mongoose";

const deviceCredentialSchema = new Schema(
  {
    deviceId: { type: String, required: true, index: true },
    keyVersion: { type: Number, required: true, min: 1 },
    encryptedDeviceKey: { type: String, required: true, select: false },
    algorithm: { type: String, enum: ["HMAC-SHA-256"], required: true },
    status: {
      type: String,
      enum: ["PENDING", "ACTIVE", "ROTATION_PENDING", "SUPERSEDED", "REVOKED"],
      default: "PENDING",
      required: true,
      index: true,
    },
    rotationExpiresAt: { type: Date, default: null, index: true },
    acceptUntil: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now, immutable: true },
    rotatedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
  },
  { versionKey: false },
);

deviceCredentialSchema.index({ deviceId: 1, keyVersion: 1 }, { unique: true });
deviceCredentialSchema.index({ deviceId: 1, status: 1 });
export const DeviceCredential = model(
  "DeviceCredential",
  deviceCredentialSchema,
);
