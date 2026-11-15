import { describe, expect, it } from "vitest";
import { telemetrySchema } from "../src/contracts/telemetry";

const valid = {
  schemaVersion: 1,
  messageType: "telemetry",
  messageId: "message-12345678",
  deviceId: "CG-NODE-00017",
  masterId: "CG-MASTER-00001",
  bootId: "boot-12345678",
  sequence: 1,
  protocolVersion: "1.0",
  firmwareVersion: "1.0.0",
  configVersion: 1,
  uptimeMs: 1000,
  eventTime: null,
  masterReceivedAt: "2026-10-25T10:00:00.000Z",

  readings: {
    temperatureC: 25.2,
    humidityPct: 50,
    rainDetected: false,
  },

  sensorStates: {
    temperatureSensor: {
      state: "OK",
      quality: "VALID",
      sampleAgeMs: 1000,
    },
  },
};

describe("telemetry contract", () => {
  it("accepts a valid v1 message", () => {
    expect(telemetrySchema.parse(valid).deviceId).toBe("CG-NODE-00017");
  });

  it("rejects unsupported schema versions", () => {
    expect(() =>
      telemetrySchema.parse({ ...valid, schemaVersion: 2 }),
    ).toThrow();
  });

  it("rejects unexpected fields", () => {
    expect(() =>
      telemetrySchema.parse({ ...valid, password: "nope" }),
    ).toThrow();
  });
});
