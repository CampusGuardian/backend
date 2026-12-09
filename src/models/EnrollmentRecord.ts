import { Schema, model } from "mongoose";

const enrollmentRecordSchema = new Schema(
  {
    sessionId: { type: String, required: true, unique: true, index: true },
    deviceId: { type: String, required: true, index: true },
    masterId: { type: String, required: true, index: true },
    initiatedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    approvedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    assignedLocation: { type: String, default: null },
    result: {
      type: String,
      enum: [
        "STARTED",
        "PROOF_VERIFIED",
        "APPROVED",
        "FAILED",
        "EXPIRED",
        "CANCELLED",
      ],
      required: true,
    },
    failureReason: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, immutable: true },
    updatedAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

enrollmentRecordSchema.index({ deviceId: 1, createdAt: -1 });
enrollmentRecordSchema.index({ masterId: 1, createdAt: -1 });
export const EnrollmentRecord = model(
  "EnrollmentRecord",
  enrollmentRecordSchema,
);
