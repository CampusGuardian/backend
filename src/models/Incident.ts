import { Schema, model } from "mongoose";

const timelineSchema = new Schema(
  {
    action: { type: String, required: true },
    fromState: { type: String, default: null },
    toState: { type: String, default: null },
    actorUserId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    reason: { type: String, default: null },
    occurredAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const incidentSchema = new Schema(
  {
    incidentId: { type: String, required: true, unique: true, index: true },
    source: {
      type: String,
      enum: ["ALERT", "MANUAL_REPORT", "STAFF_CREATED"],
      required: true,
    },
    sourceAlertId: { type: String, default: null, index: true },
    deduplicationKey: { type: String, default: null },
    reporterUserId: { type: Schema.Types.ObjectId, ref: "User", default: null },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, required: true, trim: true, maxlength: 4000 },
    category: {
      type: String,
      enum: ["WATER", "ENVIRONMENT", "DEVICE", "ELECTRICAL", "GENERAL"],
      required: true,
    },
    severity: {
      type: String,
      enum: ["CRITICAL", "HIGH", "WARNING", "INFO"],
      default: "WARNING",
      index: true,
    },
    status: {
      type: String,
      enum: [
        "OPEN",
        "ACKNOWLEDGED",
        "ASSIGNED",
        "IN_PROGRESS",
        "RESOLVED",
        "CLOSED",
        "REOPENED",
      ],
      default: "OPEN",
      index: true,
    },
    verificationStatus: {
      type: String,
      enum: ["NOT_REQUIRED", "PENDING", "PASSED", "FAILED"],
      default: "PENDING",
    },
    siteId: { type: String, required: true, index: true },
    buildingId: { type: String, default: null, index: true },
    floorId: { type: String, default: null, index: true },
    locationId: { type: String, required: true, index: true },
    deviceId: { type: String, default: null, index: true },
    sensorId: { type: String, default: null },
    evidence: { type: [Schema.Types.Mixed], default: [] },
    isSimulated: { type: Boolean, default: false, index: true },
    acknowledgedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    acknowledgedAt: { type: Date, default: null },
    assignedTo: { type: Schema.Types.ObjectId, ref: "User", default: null },
    resolvedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    closedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    resolutionSummary: { type: String, default: null, maxlength: 2000 },
    workOrderIds: { type: [String], default: [] },
    timeline: { type: [timelineSchema], default: [] },
  },
  { timestamps: true, minimize: false },
);
incidentSchema.index({ deduplicationKey: 1, status: 1 });
incidentSchema.index({ siteId: 1, locationId: 1, createdAt: -1 });
export const Incident = model("Incident", incidentSchema);
