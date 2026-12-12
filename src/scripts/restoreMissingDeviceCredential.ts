
import "dotenv/config";
import mongoose from "mongoose";
import { timingSafeEqual } from "node:crypto";

import { env } from "../config/env";
import { Device } from "../models/Device";
import { DeviceCredential } from "../models/DeviceCredential";
import {
  encryptDeviceKey,
  decryptDeviceKey,
} from "../crypto/deviceKeyEncryption";

const DEVICE_ID = "CG-PEND-F3946A5BDBAE7BE7";
const KEY_VERSION = 1;

async function main() {
  const suppliedKey = process.env.CG_RECOVERY_DEVICE_KEY;

  if (!suppliedKey) {
    throw new Error("CG_RECOVERY_DEVICE_KEY environment variable is required");
  }

  const rawKey = Buffer.from(suppliedKey, "base64url");

  if (
    rawKey.length !== 32 ||
    rawKey.toString("base64url") !== suppliedKey
  ) {
    rawKey.fill(0);
    throw new Error("Invalid provisioning key: expected canonical 32-byte Base64URL");
  }

  let connected = false;

  try {
    if (!env.DEVICE_CREDENTIAL_ENCRYPTION_KEY) {
      throw new Error("Device credential encryption is not configured");
    }

    await mongoose.connect(env.MONGODB_URI);
    connected = true;

    const device = await Device.findOne({ deviceId: DEVICE_ID });

    if (!device) {
      throw new Error("Target device does not exist");
    }

    if (device.commissioningState !== "ACTIVE") {
      throw new Error(
        `Refusing recovery: device state is ${device.commissioningState}, not ACTIVE`,
      );
    }

    const existing = await DeviceCredential.findOne({
      deviceId: DEVICE_ID,
      keyVersion: KEY_VERSION,
    });

    if (existing) {
      throw new Error(
        "Credential already exists. Refusing to overwrite it.",
      );
    }

    const encryptedDeviceKey = encryptDeviceKey(
      rawKey,
      DEVICE_ID,
      KEY_VERSION,
    );

    const decryptedKey = decryptDeviceKey(
      encryptedDeviceKey,
      DEVICE_ID,
      KEY_VERSION,
    );

    const matches =
      decryptedKey.length === rawKey.length &&
      timingSafeEqual(decryptedKey, rawKey);

    decryptedKey.fill(0);

    if (!matches) {
      throw new Error("Encryption round-trip verification failed");
    }

    await DeviceCredential.create({
      deviceId: DEVICE_ID,
      keyVersion: KEY_VERSION,
      encryptedDeviceKey,
      algorithm: "HMAC-SHA-256",
      status: "ACTIVE",
      rotationExpiresAt: null,
      acceptUntil: null,
      rotatedAt: null,
      revokedAt: null,
    });

    console.log("Credential recovery successful.");
    console.log("Device:", DEVICE_ID);
    console.log("Key version:", KEY_VERSION);
    console.log("Algorithm: HMAC-SHA-256");
    console.log("Credential status: ACTIVE");
    console.log("Encryption round-trip: VERIFIED");
  } finally {
    rawKey.fill(0);
    if (connected) {
      await mongoose.disconnect();
    }
  }
}

main().catch((error) => {
  console.error("Credential recovery failed:", error.message);
  process.exitCode = 1;
});
