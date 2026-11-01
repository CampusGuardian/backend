import { Schema, model } from "mongoose";
const auditEventSchema = new Schema(
  {
    actorUserId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    action: { type: String, required: true, index: true },
    resourceType: { type: String, required: true },
    resourceId: { type: String, required: true, index: true },
    before: { type: Schema.Types.Mixed, default: null },
    after: { type: Schema.Types.Mixed, default: null },
    reason: { type: String, default: null },
    requestId: { type: String, default: null },
    occurredAt: { type: Date, default: Date.now, immutable: true },
  },
  { versionKey: false },
);
auditEventSchema.index({ resourceType: 1, resourceId: 1, occurredAt: -1 });
export const AuditEvent = model("AuditEvent", auditEventSchema);
