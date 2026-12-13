import { Schema, model } from "mongoose";

const accountInvitationSchema = new Schema({
  email: { type: String, required: true, lowercase: true, trim: true, index: true },
  displayName: { type: String, required: true, trim: true, maxlength: 100 },
  role: { type: String, enum: ["RESIDENT", "MAINTENANCE_WORKER", "MANAGER", "ADMIN"], required: true },
  scope: {
    global: { type: Boolean, default: false },
    siteIds: { type: [String], default: [] },
    buildingIds: { type: [String], default: [] },
    floorIds: { type: [String], default: [] },
    locationIds: { type: [String], default: [] },
  },
  tokenHash: { type: String, required: true, select: false },
  passwordHash: { type: String, default: null, select: false },
  status: { type: String, enum: ["INVITED", "PENDING_VERIFICATION", "APPROVED", "REJECTED", "EXPIRED", "ACCEPTED"], default: "INVITED", index: true },
  expiresAt: { type: Date, required: true, index: true },
  createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  verifiedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  verifiedAt: { type: Date, default: null },
  rejectionReason: { type: String, default: null, maxlength: 500 },
}, { timestamps: true });
accountInvitationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });
export const AccountInvitation = model("AccountInvitation", accountInvitationSchema);
