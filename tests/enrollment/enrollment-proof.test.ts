import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { buildEnrollmentProofPayload, createEnrollmentProof, decodeBase64Url32 } from "../../src/crypto/enrollmentProof";

const context = {
  protocolVersion: "CG-ENROLLMENT-HMAC-SHA256-V1",
  sessionId: "8b3b2b42-2d7c-4b8d-a0df-8e6dfcbe1a52",
  deviceId: "CG-DEVICE-001",
  masterId: "CG-MASTER-001",
  challenge: Buffer.alloc(32, 7)
};

describe("enrollment proof canonical encoding", () => {
  it("creates a deterministic 32-byte HMAC proof", () => {
    const key = Buffer.alloc(32, 9);
    const first = createEnrollmentProof(key, context);
    const second = createEnrollmentProof(key, context);
    expect(first).toHaveLength(32);
    expect(first.equals(second)).toBe(true);
  });

  it("binds the proof to every identity and session field", () => {
    const key = Buffer.alloc(32, 9);
    const baseline = createEnrollmentProof(key, context);
    const changed = createEnrollmentProof(key, { ...context, masterId: "CG-MASTER-002" });
    expect(baseline.equals(changed)).toBe(false);
    expect(buildEnrollmentProofPayload(context).equals(buildEnrollmentProofPayload({ ...context, sessionId: "different-session" }))).toBe(false);
  });

  it("rejects non-canonical or incorrectly sized base64url values", () => {
    expect(decodeBase64Url32(randomBytes(32).toString("base64url"))).toHaveLength(32);
    expect(decodeBase64Url32("not-a-challenge")).toBeNull();
    expect(decodeBase64Url32(Buffer.alloc(31).toString("base64url"))).toBeNull();
  });

  it("uses unambiguous length-prefixed encoding", () => {
    const left = buildEnrollmentProofPayload({ ...context, deviceId: "ab", masterId: "c" });
    const right = buildEnrollmentProofPayload({ ...context, deviceId: "a", masterId: "bc" });
    expect(left.equals(right)).toBe(false);
  });
});
