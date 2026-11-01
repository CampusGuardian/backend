import { Schema, model } from "mongoose";

const locationSchema = new Schema(
  {
    locationId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      immutable: true,
    },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    type: {
      type: String,
      enum: ["SITE", "BUILDING", "FLOOR", "ROOM", "UTILITY_AREA"],
      required: true,
    },
    parentLocationId: { type: String, default: null, index: true },
    siteId: { type: String, default: null, index: true },
    buildingId: { type: String, default: null, index: true },
    floorId: { type: String, default: null, index: true },
    path: { type: [String], default: [] },
    status: {
      type: String,
      enum: ["ACTIVE", "DISABLED"],
      default: "ACTIVE",
      index: true,
    },
  },
  { timestamps: true },
);
locationSchema.index({ type: 1, parentLocationId: 1 });
export const Location = model("Location", locationSchema);
