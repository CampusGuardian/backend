import { Schema, model } from "mongoose";

const deviceSchema = new Schema(
  {
    deviceId: { type: String, required: true, unique: true, index: true },
    hardwareFamily: {
      type: String,
      enum: ["ESP8266", "ESP32", "ESP32_C3"],
      required: true,
    },
    hardwareModel: { type: String },
    deviceRole: {
      type: String,
      enum: ["MASTER", "SENSING_NODE"],
      required: true,
    },
    nodeType: {
      type: String,
      enum: ["ROOM", "WATER", "LAUNDRY"],
      required: true,
    },
    masterId: { type: String, default: null, index: true },
    siteId: { type: String, default: null, index: true },
    buildingId: { type: String, default: null },
    floorId: { type: String, default: null },
    locationId: { type: String, default: null, index: true },
    firmwareVersion: { type: String, default: null },
    protocolVersion: { type: String, default: null },
    schemaVersion: { type: Number, default: 1 },
    capabilityVersion: { type: Number, default: 1 },
    sensors: { type: [Schema.Types.Mixed], default: [] },
    capabilities: { type: [Schema.Types.Mixed], default: [] },
    configVersion: { type: Number, default: 0 },
    commissioningState: {
      type: String,
      enum: [
        "UNCLAIMED",
        "PENDING_APPROVAL",
        "CONFIGURING",
        "ACTIVE",
        "QUARANTINED",
        "RETIRED",
      ],
      default: "UNCLAIMED",
      index: true,
    },
    status: {
      type: String,
      enum: ["ONLINE", "STALE", "OFFLINE", "UNHEALTHY", "DISABLED", "UNKNOWN"],
      default: "UNKNOWN",
      index: true,
    },
    lastSeen: { type: Date, default: null },
    currentBootId: { type: String, default: null },
    currentSequence: { type: Number, default: -1 },
    currentBootCounter: { type: Number, default: 0 },
    currentUptimeMs: { type: Number, default: 0 },
    latestRuntimeFrame: { type: Schema.Types.Mixed, default: null },
    lastHealthReason: { type: String, default: null },
    latestHealth: { type: Schema.Types.Mixed, default: null },
    latestTelemetry: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: true, minimize: false },
);

export const Device = model("Device", deviceSchema);
