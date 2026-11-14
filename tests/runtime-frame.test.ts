import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decodeRuntimeFrameBase64Url, verifyRuntimeFrameHmac } from "../src/crypto/runtimeFrame";

function makeFrame() {
  const deviceId = Buffer.from("CG-0123456789ABCDEF0123456789ABCDEF", "ascii");
  const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
  const payload = Buffer.alloc(12); payload.writeFloatLE(1.25, 0); payload.writeFloatLE(-2.5, 4); payload.writeFloatLE(99, 8);
  const frame = Buffer.alloc(82 + payload.length + 16);
  frame.write("CGR2", 0, "ascii"); frame[4] = 1; frame[5] = 1; frame.writeUInt16BE(frame.length, 6);
  deviceId.copy(frame, 8); frame.writeUInt32BE(1, 48); frame.writeUInt32BE(7, 52);
  Buffer.from("00112233445566778899aabbccddeeff", "hex").copy(frame, 56);
  frame.writeUInt32BE(12, 72); frame.writeUInt32BE(5000, 76); frame.writeUInt16BE(payload.length, 80); payload.copy(frame, 82);
  const tag = createHmac("sha256", key).update(frame.subarray(0, frame.length - 16)).digest().subarray(0, 16);
  tag.copy(frame, frame.length - 16);
  return { frame, key };
}

describe("authenticated ESP-NOW runtime frame", () => {
  it("decodes canonical frame metadata and verifies truncated HMAC-SHA-256", () => {
    const { frame, key } = makeFrame();
    const parsed = decodeRuntimeFrameBase64Url(frame.toString("base64url"));
    expect(parsed).not.toBeNull();
    expect(parsed?.deviceId).toBe("CG-0123456789ABCDEF0123456789ABCDEF");
    expect(parsed?.bootCounter).toBe(7);
    expect(parsed?.sequence).toBe(12);
    expect(parsed && verifyRuntimeFrameHmac(parsed, key)).toBe(true);
  });
  it("rejects tampered bytes and noncanonical base64url", () => {
    const { frame, key } = makeFrame();
    const changed = Buffer.from(frame); changed[82] ^= 1;
    const parsed = decodeRuntimeFrameBase64Url(changed.toString("base64url"));
    expect(parsed && verifyRuntimeFrameHmac(parsed, key)).toBe(false);
    expect(decodeRuntimeFrameBase64Url(`${frame.toString("base64url")}=`)).toBeNull();
  });
  it("rejects malformed lengths and zero boot identity", () => {
    const { frame } = makeFrame();
    const wrongLength = Buffer.from(frame); wrongLength.writeUInt16BE(frame.length - 1, 6);
    expect(decodeRuntimeFrameBase64Url(wrongLength.toString("base64url"))).toBeNull();
    const zeroBoot = Buffer.from(frame); zeroBoot.fill(0, 56, 72);
    expect(decodeRuntimeFrameBase64Url(zeroBoot.toString("base64url"))).toBeNull();
  });
});
