import { Schema, model } from "mongoose";

const masterRequestNonceSchema = new Schema(
  {
    masterId: { type: String, required: true },
    nonce: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);

masterRequestNonceSchema.index({ masterId: 1, nonce: 1 }, { unique: true });
masterRequestNonceSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const MasterRequestNonce = model(
  "MasterRequestNonce",
  masterRequestNonceSchema,
);
