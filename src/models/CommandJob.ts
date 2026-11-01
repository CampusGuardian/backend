import { Schema, model } from "mongoose";

const acknowledgementSchema = new Schema(
  {
    messageId: { type: String, required: true },
    stage: { type: String, required: true },
    outcome: { type: String, required: true },
    receivedAt: { type: Date, required: true },
    configVersion: { type: Number, default: null },
    errorCode: { type: String, default: null },
    errorMessage: { type: String, default: null },
    details: { type: Schema.Types.Mixed, default: null },
  },
  { _id: false },
);

const commandJobSchema = new Schema(
  {
    commandId: { type: String, required: true, unique: true, index: true },
    messageId: { type: String, required: true },
    correlationId: { type: String, default: null },
    targetDeviceId: { type: String, required: true, index: true },
    masterId: { type: String, required: true, index: true },
    siteId: { type: String, required: true },
    floorId: { type: String, required: true },
    requestedBy: { type: String, required: true },
    operation: { type: String, enum: ["config.apply"], required: true },
    expectedCurrentConfigVersion: { type: Number, default: null },
    configVersion: { type: Number, default: null },
    payload: { type: Schema.Types.Mixed, required: true },
    status: {
      type: String,
      enum: [
        "PENDING",
        "SENT",
        "RECEIVED",
        "VALIDATED",
        "APPLIED",
        "TESTED",
        "COMPLETED",
        "REJECTED",
        "FAILED",
        "ROLLED_BACK",
        "EXPIRED",
        "TIMED_OUT",
        "SUPERSEDED",
      ],
      default: "PENDING",
      index: true,
    },
    dispatchAttempts: { type: Number, default: 0 },
    lastDispatchedAt: { type: Date, default: null },
    nextAttemptAt: { type: Date, default: Date.now, index: true },
    issuedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true, index: true },
    acknowledgements: { type: [acknowledgementSchema], default: [] },
    terminalAt: { type: Date, default: null },
    lastErrorCode: { type: String, default: null },
  },
  { timestamps: true, minimize: false },
);

commandJobSchema.index({ targetDeviceId: 1, createdAt: -1 });
commandJobSchema.index({ status: 1, nextAttemptAt: 1, expiresAt: 1 });
export const CommandJob = model("CommandJob", commandJobSchema);
