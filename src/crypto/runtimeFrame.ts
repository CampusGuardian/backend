import { createHmac, createHash, timingSafeEqual } from "node:crypto";

export const RUNTIME_FRAME_PROTOCOL = "CG-ESP-NOW-HMAC-SHA256-128-V1";
const HEADER_BYTES = 82;
const TAG_BYTES = 16;
const MAX_PAYLOAD_BYTES = 64;
const MAX_FRAME_BYTES = HEADER_BYTES + MAX_PAYLOAD_BYTES + TAG_BYTES;

export type ParsedRuntimeFrame = {
  frame: Buffer;
  frameDigest: string;
  packetType: "heartbeat" | "telemetry";
  deviceId: string;
  keyVersion: number;
  bootCounter: number;
  bootId: string;
  sequence: number;
  uptimeMs: number;
  payload: Buffer;
  values: [number, number, number];
};

function readU16BE(b: Buffer, o: number) { return b.readUInt16BE(o); }
function readU32BE(b: Buffer, o: number) { return b.readUInt32BE(o); }

export function decodeRuntimeFrameBase64Url(value: string): ParsedRuntimeFrame | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > 256) return null;
  const frame = Buffer.from(value, "base64url");
  if (frame.toString("base64url") !== value || frame.length < HEADER_BYTES + TAG_BYTES || frame.length > MAX_FRAME_BYTES) return null;
  if (frame.subarray(0, 4).toString("ascii") !== "CGR2" || frame[4] !== 1) return null;
  if (frame[5] !== 1 && frame[5] !== 2) return null;
  if (readU16BE(frame, 6) !== frame.length) return null;
  const payloadLength = readU16BE(frame, 80);
  if (payloadLength > MAX_PAYLOAD_BYTES || frame.length !== HEADER_BYTES + payloadLength + TAG_BYTES) return null;
  const rawId = frame.subarray(8, 48);
  const nul = rawId.indexOf(0);
  if (nul <= 0 || rawId.subarray(nul).some(byte => byte !== 0)) return null;
  const deviceId = rawId.subarray(0, nul).toString("ascii");
  if (!/^[A-Z0-9-]{3,39}$/.test(deviceId)) return null;
  const keyVersion = readU32BE(frame, 48);
  const bootCounter = readU32BE(frame, 52);
  const bootIdBytes = frame.subarray(56, 72);
  if (bootIdBytes.length !== 16 || bootIdBytes.every(byte => byte === 0)) return null;
  const sequence = readU32BE(frame, 72);
  const uptimeMs = readU32BE(frame, 76);
  const payload = frame.subarray(HEADER_BYTES, HEADER_BYTES + payloadLength);
  if (keyVersion < 1 || bootCounter < 1 || sequence < 1 || payloadLength !== 12) return null;
  const values: [number, number, number] = [payload.readFloatLE(0), payload.readFloatLE(4), payload.readFloatLE(8)];
  if (!values.every(Number.isFinite)) return null;
  return {
    frame,
    frameDigest: createHash("sha256").update(frame).digest("hex"),
    packetType: frame[5] === 1 ? "heartbeat" : "telemetry",
    deviceId,
    keyVersion,
    bootCounter,
    bootId: bootIdBytes.toString("hex"),
    sequence,
    uptimeMs,
    payload,
    values
  };
}

export function verifyRuntimeFrameHmac(parsed: ParsedRuntimeFrame, deviceKey: Buffer): boolean {
  if (deviceKey.length !== 32) return false;
  const expected = createHmac("sha256", deviceKey).update(parsed.frame.subarray(0, parsed.frame.length - TAG_BYTES)).digest().subarray(0, TAG_BYTES);
  const received = parsed.frame.subarray(parsed.frame.length - TAG_BYTES);
  return received.length === TAG_BYTES && timingSafeEqual(expected, received);
}
