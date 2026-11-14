import { createHmac, timingSafeEqual } from "node:crypto";

export const ENROLLMENT_PROTOCOL_VERSION = "CG-ENROLLMENT-HMAC-SHA256-V1";

function lengthPrefix(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length, 0);
  return Buffer.concat([length, value]);
}

/** Canonical proof bytes: domain-separated, uint32-BE length-prefixed UTF-8 fields,
 * followed by the raw 32-byte challenge as a length-prefixed field.
 */
export function buildEnrollmentProofPayload(input: {
  protocolVersion: string;
  sessionId: string;
  deviceId: string;
  masterId: string;
  challenge: Buffer;
}): Buffer {
  if (input.challenge.length !== 32) throw new Error("Enrollment challenge must be exactly 32 bytes");
  const fields = [
    Buffer.from("CAMPUS-GUARDIAN-ENROLLMENT-PROOF-V1", "utf8"),
    Buffer.from(input.protocolVersion, "utf8"),
    Buffer.from(input.sessionId, "utf8"),
    Buffer.from(input.deviceId, "utf8"),
    Buffer.from(input.masterId, "utf8"),
    input.challenge
  ];
  return Buffer.concat(fields.map(lengthPrefix));
}

export function createEnrollmentProof(deviceKey: Buffer, input: {
  protocolVersion: string; sessionId: string; deviceId: string; masterId: string; challenge: Buffer;
}): Buffer {
  if (deviceKey.length !== 32) throw new Error("Device key must be exactly 32 bytes");
  return createHmac("sha256", deviceKey).update(buildEnrollmentProofPayload(input)).digest();
}

export function safeEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

export function decodeBase64Url32(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  if (decoded.length !== 32 || decoded.toString("base64url") !== value) return null;
  return decoded;
}
