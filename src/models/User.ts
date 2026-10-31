import { Schema, model } from "mongoose";

export const USER_ROLES = [
  "RESIDENT",
  "MAINTENANCE_WORKER",
  "MANAGER",
  "ADMIN",
] as const;
export type UserRole = (typeof USER_ROLES)[number];

const userSchema = new Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    displayName: { type: String, required: true, trim: true, maxlength: 100 },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, enum: USER_ROLES, required: true },
    status: {
      type: String,
      enum: ["ACTIVE", "DISABLED", "LOCKED"],
      default: "ACTIVE",
      index: true,
    },
    scope: {
      global: { type: Boolean, default: false },
      siteIds: { type: [String], default: [] },
      buildingIds: { type: [String], default: [] },
      floorIds: { type: [String], default: [] },
      locationIds: { type: [String], default: [] },
    },
    failedLoginCount: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    lastLoginAt: { type: Date, default: null },
  },
  { timestamps: true },
);

export const User = model("User", userSchema);
