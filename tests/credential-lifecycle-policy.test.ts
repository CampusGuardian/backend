import { describe, expect, it } from "vitest";
import { isRotationCancellationAllowed, isRuntimeCredentialWithinWindow } from "../src/services/credentialPolicy";

describe("device credential lifecycle windows", () => {
  const now = new Date("2026-11-15T06:00:00.000Z");
  it("accepts an active key without an overlap deadline", () => {
    expect(isRuntimeCredentialWithinWindow({ status: "ACTIVE", acceptUntil: null }, now)).toBe(true);
  });
  it("accepts the previous key only until its overlap deadline", () => {
    expect(isRuntimeCredentialWithinWindow({ status: "ACTIVE", acceptUntil: new Date(now.getTime() + 1000) }, now)).toBe(true);
    expect(isRuntimeCredentialWithinWindow({ status: "ACTIVE", acceptUntil: now }, now)).toBe(false);
  });
  it("accepts a staged key only before rotation expiry", () => {
    expect(isRuntimeCredentialWithinWindow({ status: "ROTATION_PENDING", rotationExpiresAt: new Date(now.getTime() + 1000) }, now)).toBe(true);
    expect(isRuntimeCredentialWithinWindow({ status: "ROTATION_PENDING", rotationExpiresAt: now }, now)).toBe(false);
  });
  it("rejects revoked and superseded keys", () => {
    expect(isRuntimeCredentialWithinWindow({ status: "REVOKED" }, now)).toBe(false);
    expect(isRuntimeCredentialWithinWindow({ status: "SUPERSEDED" }, now)).toBe(false);
  });
  it("allows cancellation only while the old-key overlap remains open", () => {
    expect(isRotationCancellationAllowed(new Date(now.getTime() + 1), now)).toBe(true);
    expect(isRotationCancellationAllowed(now, now)).toBe(false);
    expect(isRotationCancellationAllowed(null, now)).toBe(false);
  });
});
