import { Schema, model } from "mongoose";
const entrySchema = new Schema(
  {
    actorUserId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    text: { type: String, required: true, maxlength: 2000 },
    kind: {
      type: String,
      enum: ["NOTE", "WORK", "BLOCKER", "EVIDENCE"],
      default: "NOTE",
    },
    occurredAt: { type: Date, default: Date.now },
  },
  { _id: false },
);
const transitionSchema = new Schema(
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
const ticketSchema = new Schema(
  {
    ticketId: { type: String, required: true, unique: true, index: true },
    incidentId: { type: String, required: true, index: true },
    title: { type: String, required: true, maxlength: 160 },
    description: { type: String, required: true, maxlength: 4000 },
    priority: {
      type: String,
      enum: ["CRITICAL", "HIGH", "NORMAL", "LOW"],
      default: "NORMAL",
      index: true,
    },
    status: {
      type: String,
      enum: [
        "OPEN",
        "ASSIGNED",
        "IN_PROGRESS",
        "BLOCKED",
        "RESOLVED",
        "VERIFICATION_FAILED",
        "CLOSED",
        "REOPENED",
      ],
      default: "OPEN",
      index: true,
    },
    siteId: { type: String, required: true, index: true },
    buildingId: { type: String, default: null, index: true },
    floorId: { type: String, default: null, index: true },
    locationId: { type: String, required: true, index: true },
    deviceId: { type: String, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    assignedTo: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    dueAt: { type: Date, default: null },
    workEntries: { type: [entrySchema], default: [] },
    verification: { type: Schema.Types.Mixed, default: null },
    resolutionSummary: { type: String, default: null, maxlength: 2000 },
    transitions: { type: [transitionSchema], default: [] },
  },
  { timestamps: true, minimize: false },
);
ticketSchema.index({ siteId: 1, status: 1, createdAt: -1 });
export const MaintenanceTicket = model("MaintenanceTicket", ticketSchema);
