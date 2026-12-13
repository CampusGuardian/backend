import { Schema, model } from "mongoose";

const notificationSchema = new Schema(
  {
    recipientUserId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    type: { type: String, enum: ["INCIDENT_CREATED", "INCIDENT_UPDATED", "WORK_ORDER_CREATED", "WORK_ORDER_ASSIGNED", "WORK_ORDER_UPDATED"], required: true },
    title: { type: String, required: true, maxlength: 140 },
    body: { type: String, required: true, maxlength: 280 },
    resourceType: { type: String, enum: ["INCIDENT", "WORK_ORDER"], required: true },
    resourceId: { type: String, required: true, maxlength: 120 },
    locationId: { type: String, required: true, index: true },
    deduplicationKey: { type: String, required: true, maxlength: 220 },
    readAt: { type: Date, default: null, index: true },
  },
  { timestamps: true, minimize: false },
);
notificationSchema.index({ recipientUserId: 1, createdAt: -1 });
notificationSchema.index({ recipientUserId: 1, deduplicationKey: 1 }, { unique: true });
export const Notification = model("Notification", notificationSchema);
