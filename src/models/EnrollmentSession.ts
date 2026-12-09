import { Schema, model } from "mongoose";

const enrollmentSessionSchema = new Schema(
  {
    sessionId: { type: String, required: true, unique: true, immutable: true },
    deviceId: { type: String, required: true, index: true, immutable: true },
    masterId: { type: String, required: true, index: true, immutable: true },
    initiatedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      immutable: true,
    },
    challenge: { type: String, required: true, select: false },
    protocolVersion: {
      type: String,
      required: true,
      default: "CG-ENROLLMENT-HMAC-SHA256-V1",
      immutable: true,
    },
    keyVersion: { type: Number, required: true, min: 1, immutable: true },
    status: {
      type: String,
      enum: [
        "AUTHENTICATING",
        "PENDING_APPROVAL",
        "APPROVED",
        "FAILED",
        "EXPIRED",
        "CANCELLED",
      ],
      required: true,
      default: "AUTHENTICATING",
      index: true,
    },
    expiresAt: { type: Date, required: true },
    cleanupAt: { type: Date, default: null },
    attemptCount: { type: Number, required: true, default: 0, min: 0 },
    challengeDeliveryCount: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    lastChallengeDeliveredAt: { type: Date, default: null },
    proofVerifiedAt: { type: Date, default: null },
    failureCode: { type: String, default: null },
  },
  { timestamps: true, versionKey: false },
);

// enrollmentSessionSchema.index(
//   { deviceId: 1 },
//   { unique: true, partialFilterExpression: { status: "AUTHENTICATING" } },
// );
enrollmentSessionSchema.index({ cleanupAt: 1 }, { expireAfterSeconds: 0 });
enrollmentSessionSchema.index({ masterId: 1, status: 1, createdAt: -1 });
enrollmentSessionSchema.index({ status: 1, expiresAt: 1 });

export const EnrollmentSession = model(
  "EnrollmentSession",
  enrollmentSessionSchema,
);
