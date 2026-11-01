import { describe, expect, it } from "vitest";
import {
  healthMessageSchema,
  telemetrySchema,
  validateReadingsAgainstCapabilities,
} from "../../src/contracts/telemetry";
import { evaluateDeviceHealth } from "../../src/services/deviceHealthService";

const capabilities = [
  {
    sensorId: "temp_1",
    sensorType: "DHT11",
    readingKeys: ["temperatureC", "humidityPct"],
    valueTypes: {
      temperatureC: "number" as const,
      humidityPct: "number" as const,
    },
    ranges: {
      temperatureC: { min: -10, max: 80 },
      humidityPct: { min: 0, max: 100 },
    },
  },
];

describe("telemetry contract", () => {
  it("requires a boot identity and a stable message identity", () => {
    const validMessage = {
      schemaVersion: 1,
      messageType: "telemetry",
      messageId: "message-0001",
      deviceId: "CG-NODE-001",
      masterId: "CG-MASTER-01",
      bootId: "boot-session-001",
      sequence: 1,
      protocolVersion: "1.0",
      firmwareVersion: "1.0.0",
      configVersion: 0,
      uptimeMs: 1000,
      eventTime: null,
      masterReceivedAt: null,
      readings: { temperatureC: 25 },
      sensorStates: {
        temp_1: { state: "OK", quality: "VALID", sampleAgeMs: 0 },
      },
    };
    expect(telemetrySchema.safeParse(validMessage).success).toBe(true);
    const { bootId: _bootId, ...withoutBootId } = validMessage;
    expect(telemetrySchema.safeParse(withoutBootId).success).toBe(false);
  });

  it("rejects undeclared reading keys", () => {
    expect(
      validateReadingsAgainstCapabilities(
        { temperatureC: 25, co2ppm: 400 },
        { temp_1: { state: "OK", quality: "VALID" } },
        capabilities,
      ),
    ).toEqual({ valid: false, reason: "UNDECLARED_READING_KEY" });
  });

  it("rejects values outside registered capability bounds", () => {
    expect(
      validateReadingsAgainstCapabilities(
        { humidityPct: 140 },
        { temp_1: { state: "OK", quality: "VALID" } },
        capabilities,
      ),
    ).toEqual({
      valid: false,
      reason: "READING_OUT_OF_RANGE",
      key: "humidityPct",
    });
  });

  it("accepts readings declared by registered sensor capabilities", () => {
    expect(
      validateReadingsAgainstCapabilities(
        { temperatureC: 25, humidityPct: 60 },
        { temp_1: { state: "OK", quality: "VALID" } },
        capabilities,
      ),
    ).toEqual({ valid: true });
  });

  it("rejects a reading with the wrong value type", () => {
    expect(
      validateReadingsAgainstCapabilities(
        { temperatureC: "warm" },
        { temp_1: { state: "OK", quality: "VALID" } },
        capabilities,
      ),
    ).toEqual({
      valid: false,
      reason: "READING_TYPE_MISMATCH",
      key: "temperatureC",
    });
  });

  it("requires state for every registered sensor", () => {
    expect(
      validateReadingsAgainstCapabilities(
        { temperatureC: 25 },
        {},
        capabilities,
      ),
    ).toEqual({ valid: false, reason: "MISSING_SENSOR_STATE" });
  });
});

describe("device health evaluation", () => {
  const now = new Date("2026-11-01T10:00:00.000Z");
  const base = {
    commissioningState: "ACTIVE",
    now,
    staleAfterSeconds: 30,
    offlineAfterSeconds: 120,
  };
  it("returns ONLINE for recent telemetry", () => {
    expect(
      evaluateDeviceHealth({
        ...base,
        lastSeen: new Date(now.getTime() - 30_000),
      }).status,
    ).toBe("ONLINE");
  });
  it("returns STALE after the stale threshold", () => {
    expect(
      evaluateDeviceHealth({
        ...base,
        lastSeen: new Date(now.getTime() - 120_000),
      }).status,
    ).toBe("STALE");
  });
  it("returns OFFLINE after the offline threshold", () => {
    expect(
      evaluateDeviceHealth({
        ...base,
        lastSeen: new Date(now.getTime() - 240_000),
      }).status,
    ).toBe("OFFLINE");
  });
  it("returns UNHEALTHY for sensor faults", () => {
    expect(
      evaluateDeviceHealth({ ...base, lastSeen: now, faultReported: true })
        .status,
    ).toBe("UNHEALTHY");
  });
  it("returns DISABLED for quarantined devices", () => {
    expect(
      evaluateDeviceHealth({
        ...base,
        commissioningState: "QUARANTINED",
        lastSeen: now,
      }).status,
    ).toBe("DISABLED");
  });
  it("does not call an uncommissioned device online", () => {
    expect(
      evaluateDeviceHealth({
        ...base,
        commissioningState: "CONFIGURING",
        lastSeen: now,
      }).status,
    ).toBe("UNKNOWN");
  });
});

describe("health message contract", () => {
  it("accepts the frozen health envelope", () => {
    const message = {
      schemaVersion: 1,
      messageType: "health",
      messageId: "health-message-001",
      deviceId: "CG-NODE-001",
      masterId: "CG-MASTER-01",
      bootId: "boot-session-001",
      sequence: 2,
      uptimeMs: 2000,
      firmwareVersion: "1.0.0",
      protocolVersion: "1.0",
      configVersion: 0,
      health: {
        overall: "OK",
        connectivity: { espNow: "CONNECTED", mqtt: "NOT_APPLICABLE" },
        storage: "OK",
        watchdog: "OK",
        sensors: { temp_1: "OK" },
      },
    };
    expect(healthMessageSchema.safeParse(message).success).toBe(true);
  });
});
