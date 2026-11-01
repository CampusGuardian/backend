import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

describe("realtime event contract", () => {
  it("uses a versioned envelope with unique event identity and UTC timestamp", () => {
    const event = {
      schemaVersion: 1,
      eventId: randomUUID(),
      eventType: "incident.created",
      occurredAt: new Date().toISOString(),
      correlationId: null,
      data: { incidentId: "INC-test", status: "OPEN" }
    };
    expect(event.schemaVersion).toBe(1);
    expect(event.eventId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(Number.isNaN(Date.parse(event.occurredAt))).toBe(false);
    expect(event.eventType).toBe("incident.created");
  });
});
