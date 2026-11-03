import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { env } from "../config/env";
import { AppError } from "../lib/errors";

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

function getEncryptionKey(): Buffer {
  const encoded = env.DEVICE_CREDENTIAL_ENCRYPTION_KEY;
  if (!encoded) {
    throw new AppError(503, "DEVICE_CREDENTIAL_ENCRYPTION_NOT_CONFIGURED", "Device credential provisioning is unavailable until DEVICE_CREDENTIAL_ENCRYPTION_KEY is configured");
  }
  let key: Buffer;
  try {
    key = Buffer.from(encoded, "base64");
  } catch {
    throw new AppError(503, "DEVICE_CREDENTIAL_ENCRYPTION_MISCONFIGURED", "Device credential encryption key is invalid");
  }
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) {
    throw new AppError(503, "DEVICE_CREDENTIAL_ENCRYPTION_MISCONFIGURED", "DEVICE_CREDENTIAL_ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }
  return key;
}

/** AES-256-GCM envelope: v1.<base64url iv>.<base64url auth tag>.<base64url ciphertext>. */
export function encryptDeviceKey(deviceKey: Buffer, deviceId: string, keyVersion: number): string {
  if (deviceKey.length !== 32) throw new Error("Device keys must be exactly 32 bytes");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  cipher.setAAD(Buffer.from(`${deviceId}|${keyVersion}|HMAC-SHA-256`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(deviceKey), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

/** Exposed for controlled provisioning only; never use in ordinary device read APIs. */
export function decryptDeviceKey(envelope: string, deviceId: string, keyVersion: number): Buffer {
  const [version, ivText, tagText, ciphertextText, extra] = envelope.split(".");
  if (version !== VERSION || !ivText || !tagText || ciphertextText === undefined || extra !== undefined) {
    throw new Error("Unsupported device-key envelope");
  }
  const iv = Buffer.from(ivText, "base64url");
  const tag = Buffer.from(tagText, "base64url");
  const ciphertext = Buffer.from(ciphertextText, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || ciphertext.length !== 32) {
    throw new Error("Invalid device-key envelope");
  }
  const decipher = createDecipheriv("aes-256-gcm", getEncryptionKey(), iv);
  decipher.setAAD(Buffer.from(`${deviceId}|${keyVersion}|HMAC-SHA-256`, "utf8"));
  decipher.setAuthTag(tag);
  const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (key.length !== 32) throw new Error("Invalid decrypted device key");
  return key;
}
