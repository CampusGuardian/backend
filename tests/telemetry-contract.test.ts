import { describe, expect, it } from "vitest";
import { telemetrySchema } from "../src/contracts/telemetry";

const valid = {
  schemaVersion: 1,
  messageId: "message-12345678",
  deviceId: "CG-NODE-00017",
  masterId: "CG-MASTER-00001",
  nodeType: "ROOM",
  siteId: "SITE01",
  buildingId: "BUILDING01",
  floorId: "FLOOR01",
  locationId: "ROOM102",
  firmwareVersion: "1.0.0",
  protocolVersion: "1.0",
  sequence: 1,
  bootId: "boot-1",
  uptimeMs: 1000,
  eventTime: null,
  masterReceivedAt: "2026-10-25T10:00:00.000Z",
  readings: { temperatureC: 25.2, humidityPct: 50, rainDetected: false }
};

describe("telemetry contract", () => {
  it("accepts a valid v1 message", () => {
    expect(telemetrySchema.parse(valid).deviceId).toBe("CG-NODE-00017");
  });

  it("rejects unsupported schema versions", () => {
    expect(() => telemetrySchema.parse({ ...valid, schemaVersion: 2 })).toThrow();
  });

  it("rejects unexpected fields", () => {
    expect(() => telemetrySchema.parse({ ...valid, password: "nope" })).toThrow();
  });
});
