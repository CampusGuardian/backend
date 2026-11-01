import { describe, expect, it } from "vitest";
import {
  canTransitionIncident,
  canTransitionTicket,
} from "../../src/services/incidentService";

describe("incident lifecycle contract", () => {
  it("requires a resolved incident before closure", () => {
    expect(canTransitionIncident("close", "OPEN")).toBe(false);
    expect(canTransitionIncident("close", "RESOLVED")).toBe(true);
  });
  it("allows verification only after resolution", () => {
    expect(canTransitionIncident("verify", "IN_PROGRESS")).toBe(false);
    expect(canTransitionIncident("verify", "RESOLVED")).toBe(true);
  });
  it("supports reopening a closed incident", () => {
    expect(canTransitionIncident("reopen", "CLOSED")).toBe(true);
  });
});

describe("maintenance lifecycle contract", () => {
  it("requires independent verification before closure", () => {
    expect(canTransitionTicket("close", "IN_PROGRESS")).toBe(false);
    expect(canTransitionTicket("close", "RESOLVED")).toBe(true);
  });
  it("allows a blocked ticket to be resolved", () => {
    expect(canTransitionTicket("resolve", "BLOCKED")).toBe(true);
  });
  it("supports reopening after failed verification", () => {
    expect(canTransitionTicket("reopen", "VERIFICATION_FAILED")).toBe(true);
  });
});
