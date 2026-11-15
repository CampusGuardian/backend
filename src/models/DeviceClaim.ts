import { Schema, model } from "mongoose";

const deviceClaimSchema = new Schema(
  {
    deviceId: { type: String, required: true, index: true },
    claimSecretHash: {
      type: String,
      required: true,
      unique: true,
      select: false,
    },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
    status: {
      type: String,
      enum: ["AVAILABLE", "CONSUMED", "REVOKED", "EXPIRED"],
      default: "AVAILABLE",
      required: true,
      index: true,
    },
  },
  { timestamps: true, versionKey: false },
);

deviceClaimSchema.index({ deviceId: 1, status: 1 });
deviceClaimSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const DeviceClaim = model("DeviceClaim", deviceClaimSchema);
