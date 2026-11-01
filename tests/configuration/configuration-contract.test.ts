import { describe, expect, it } from "vitest";
import {
  acknowledgementSchema,
  createConfigurationJobSchema,
} from "../../src/contracts/configuration";

describe("Phase 5 configuration contracts", () => {
  it("accepts a bounded configuration request", () => {
    const parsed = createConfigurationJobSchema.parse({
      expectedCurrentConfigVersion: 0,
      settings: {
        sampleIntervalMs: 2000,
        reportIntervalMs: 5000,
        logLevel: "INFO",
      },
    });
    expect(parsed.expiresInSeconds).toBe(120);
  });

  it("rejects report intervals shorter than sample intervals", () => {
    expect(() =>
      createConfigurationJobSchema.parse({
        expectedCurrentConfigVersion: 0,
        settings: { sampleIntervalMs: 5000, reportIntervalMs: 1000 },
      }),
    ).toThrow();
  });

  it("rejects unknown configuration keys", () => {
    expect(() =>
      createConfigurationJobSchema.parse({
        expectedCurrentConfigVersion: 0,
        settings: { gpioPin: 4 },
      }),
    ).toThrow();
  });

  it("accepts a valid acknowledgement envelope", () => {
    const parsed = acknowledgementSchema.parse({
      schemaVersion: 1,
      messageType: "ack",
      messageId: "ack-1",
      commandId: "2bb98e88-94a5-4fc1-98a0-9fce74cba3cc",
      deviceId: "CG-NODE-00017",
      masterId: "CG-MASTER-00001",
      bootId: "boot-1",
      stage: "APPLIED",
      outcome: "SUCCESS",
      configVersion: 1,
    });
    expect(parsed.stage).toBe("APPLIED");
  });
});
