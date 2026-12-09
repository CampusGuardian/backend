import { Schema, model } from "mongoose";

/** Broker identity metadata only. The MQTT password is issued once and is never stored here. */
const masterBrokerCredentialSchema = new Schema(
  {
    masterId: { type: String, required: true, unique: true, index: true },
    username: { type: String, required: true, unique: true, index: true },
    credentialVersion: { type: Number, required: true, min: 1, default: 1 },
    status: {
      type: String,
      enum: ["ACTIVE", "REVOKED"],
      required: true,
      default: "ACTIVE",
      index: true,
    },
    issuedAt: { type: Date, default: Date.now, immutable: true },
    rotatedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    issuedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { versionKey: false },
);

export const MasterBrokerCredential = model(
  "MasterBrokerCredential",
  masterBrokerCredentialSchema,
);
