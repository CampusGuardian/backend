import type { Request, Response, NextFunction } from "express";
import { createHash, createHmac } from "node:crypto";
import { Device } from "../models/Device";
import { DeviceCredential } from "../models/DeviceCredential";
import { MasterRequestNonce } from "../models/MasterRequestNonce";
import { decryptDeviceKey } from "../crypto/deviceKeyEncryption";
import { AppError } from "../lib/errors";
import { safeEqual } from "../crypto/enrollmentProof";
import { env } from "../config/env";

const MAX_CLOCK_SKEW_MS = 60_000;

declare global {
  namespace Express {
    interface Request {
      master?: { deviceId: string };
      rawBody?: Buffer;
    }
  }
}

export function buildMasterRequestSigningBytes(input: {
  masterId: string;
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  rawBody: Buffer;
}): Buffer {
  const bodyHash = createHash("sha256").update(input.rawBody).digest("hex");
  return Buffer.from(
    [
      "CAMPUS-GUARDIAN-MASTER-HTTP-V1",
      input.masterId,
      input.method.toUpperCase(),
      input.path,
      input.timestamp,
      input.nonce,
      bodyHash,
    ].join("\n"),
    "utf8",
  );
}

export async function authenticateMaster(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  let key: Buffer | undefined;
  try {
    if (env.NODE_ENV === "production" && !req.secure) {
      throw new AppError(
        403,
        "HTTPS_REQUIRED",
        "Master internal endpoints are available only over HTTPS",
      );
    }
    if (
      !req.is("application/json") ||
      (req.header("content-encoding") &&
        req.header("content-encoding") !== "identity")
    ) {
      throw new AppError(
        415,
        "MASTER_REQUEST_FORMAT_UNSUPPORTED",
        "Master requests must use an uncompressed application/json body",
      );
    }
    const masterId = req.header("x-cg-master-id") ?? "";
    const timestamp = req.header("x-cg-master-timestamp") ?? "";
    const nonce = req.header("x-cg-master-nonce") ?? "";
    const signature = req.header("x-cg-master-signature") ?? "";
    const nonceBytes = /^[A-Za-z0-9_-]{22,86}$/.test(nonce)
      ? Buffer.from(nonce, "base64url")
      : Buffer.alloc(0);
    if (
      !/^[A-Za-z0-9_-]{3,128}$/.test(masterId) ||
      !/^\d{13}$/.test(timestamp) ||
      nonceBytes.length < 16 ||
      nonceBytes.length > 64 ||
      nonceBytes.toString("base64url") !== nonce ||
      !/^[A-Za-z0-9_-]{43}$/.test(signature)
    ) {
      throw new AppError(
        401,
        "MASTER_AUTHENTICATION_REQUIRED",
        "A valid Master authentication signature is required",
      );
    }
    const timestampMs = Number(timestamp);
    if (
      !Number.isSafeInteger(timestampMs) ||
      Math.abs(Date.now() - timestampMs) > MAX_CLOCK_SKEW_MS
    ) {
      throw new AppError(
        401,
        "MASTER_REQUEST_EXPIRED",
        "Master request timestamp is outside the allowed clock window",
      );
    }

    const device = await Device.findOne({
      deviceId: masterId,
      deviceRole: "MASTER",
      commissioningState: "ACTIVE",
    }).lean();
    if (!device)
      throw new AppError(
        401,
        "MASTER_NOT_AUTHORIZED",
        "Master is not registered and active",
      );
    const credential = await DeviceCredential.findOne({
      deviceId: masterId,
      status: "ACTIVE",
      $or: [
        { acceptUntil: null },
        { acceptUntil: { $exists: false } },
        { acceptUntil: { $gt: new Date() } },
      ],
    }).select("+encryptedDeviceKey");
    if (!credential)
      throw new AppError(
        401,
        "MASTER_CREDENTIAL_INACTIVE",
        "Master credential is not active",
      );

    key = decryptDeviceKey(
      credential.encryptedDeviceKey,
      masterId,
      credential.keyVersion,
    );
    const rawBody = req.rawBody ?? Buffer.alloc(0);
    const expected = createHmac("sha256", key)
      .update(
        buildMasterRequestSigningBytes({
          masterId,
          method: req.method,
          path: req.originalUrl,
          timestamp,
          nonce,
          rawBody,
        }),
      )
      .digest();
    const received = Buffer.from(signature, "base64url");
    if (
      received.length !== 32 ||
      received.toString("base64url") !== signature ||
      !safeEqual(expected, received)
    ) {
      throw new AppError(
        401,
        "MASTER_SIGNATURE_INVALID",
        "Master request signature is invalid",
      );
    }

    try {
      await MasterRequestNonce.create({
        masterId,
        nonce,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      });
    } catch (error: any) {
      if (error?.code === 11000)
        throw new AppError(
          401,
          "MASTER_REQUEST_REPLAYED",
          "Master request nonce has already been used",
        );
      throw error;
    }
    req.master = { deviceId: masterId };
    next();
  } catch (error) {
    next(error);
  } finally {
    key?.fill(0);
  }
}
