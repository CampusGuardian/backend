import { Schema, model } from "mongoose";

const enrollmentMqttReceiptSchema = new Schema(
  {
    masterId: { type: String, required: true, immutable: true },
    messageId: { type: String, required: true, immutable: true },
    sessionId: { type: String, required: true, immutable: true },
    deviceId: { type: String, required: true, immutable: true },
    status: {
      type: String,
      enum: ["PROCESSING", "PROCESSED", "REJECTED", "RETRYABLE_FAILURE"],
      required: true,
      default: "PROCESSING",
      index: true,
    },
    failureCode: { type: String, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false },
);

enrollmentMqttReceiptSchema.index(
  { masterId: 1, messageId: 1 },
  { unique: true },
);
enrollmentMqttReceiptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const EnrollmentMqttReceipt = model(
  "EnrollmentMqttReceipt",
  enrollmentMqttReceiptSchema,
);
