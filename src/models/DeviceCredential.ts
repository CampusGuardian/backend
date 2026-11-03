import { Schema, model } from "mongoose";

const deviceCredentialSchema = new Schema({
  deviceId: { type: String, required: true, unique: true, index: true },
  keyVersion: { type: Number, required: true, min: 1 },
  encryptedDeviceKey: { type: String, required: true, select: false },
  algorithm: { type: String, enum: ["HMAC-SHA-256"], required: true },
  status: { type: String, enum: ["PENDING", "ACTIVE", "REVOKED"], default: "PENDING", required: true, index: true },
  createdAt: { type: Date, default: Date.now, immutable: true },
  rotatedAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null }
}, { versionKey: false });

deviceCredentialSchema.index({ deviceId: 1, keyVersion: 1 }, { unique: true });
export const DeviceCredential = model("DeviceCredential", deviceCredentialSchema);
