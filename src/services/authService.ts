import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { env } from "../config/env";
import { User, type UserRole } from "../models/User";
import { AuthSession } from "../models/AuthSession";
import { AppError } from "../lib/errors";

const ISSUER = "campus-guardian-api";
const AUDIENCE = "campus-guardian-clients";
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ACCESS_TTL_SECONDS = 15 * 60;

export type AuthPrincipal = {
  userId: string;
  sessionId: string;
  role: UserRole;
  status: string;
  scope: {
    global: boolean;
    siteIds: string[];
    buildingIds: string[];
    floorIds: string[];
    locationIds: string[];
  };
};

function hashToken(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}
function newRefreshToken() {
  return crypto.randomBytes(48).toString("base64url");
}
function issueAccessToken(userId: string, sessionId: string) {
  return jwt.sign({ sid: sessionId }, env.JWT_ACCESS_SECRET, {
    algorithm: "HS256",
    subject: userId,
    issuer: ISSUER,
    audience: AUDIENCE,
    expiresIn: ACCESS_TTL_SECONDS,
  });
}

export async function authenticatePassword(
  email: string,
  password: string,
  meta: { userAgent?: string; ipAddress?: string },
) {
  const user = await User.findOne({ email: email.toLowerCase() }).select(
    "+passwordHash",
  );
  // Same response for unknown email and wrong password.
  if (!user)
    throw new AppError(
      401,
      "INVALID_CREDENTIALS",
      "Email or password is incorrect",
    );
  if (
    user.status !== "ACTIVE" ||
    (user.lockedUntil && user.lockedUntil > new Date())
  ) {
    throw new AppError(
      401,
      "INVALID_CREDENTIALS",
      "Email or password is incorrect",
    );
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    user.failedLoginCount += 1;
    if (user.failedLoginCount >= 8)
      user.lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
    await user.save();
    throw new AppError(
      401,
      "INVALID_CREDENTIALS",
      "Email or password is incorrect",
    );
  }

  user.failedLoginCount = 0;
  user.lockedUntil = null;
  user.lastLoginAt = new Date();
  await user.save();

  const refreshToken = newRefreshToken();
  const session = await AuthSession.create({
    userId: user._id,
    refreshTokenHash: hashToken(refreshToken),
    expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
    userAgent: meta.userAgent?.slice(0, 300) ?? null,
    ipAddress: meta.ipAddress ?? null,
  });
  return {
    accessToken: issueAccessToken(user.id, session.id),
    refreshToken,
    user: publicUser(user),
  };
}

export async function rotateRefreshToken(
  token: string,
  meta: { userAgent?: string; ipAddress?: string },
) {
  const tokenHash = hashToken(token);
  const now = new Date();
  const nextToken = newRefreshToken();
  const nextHash = hashToken(nextToken);

  // Compare-and-swap: only one concurrent request can consume this exact token.
  const current = await AuthSession.findOneAndUpdate(
    { refreshTokenHash: tokenHash, expiresAt: { $gt: now }, revokedAt: null },
    {
      $set: {
        refreshTokenHash: nextHash,
        userAgent: meta.userAgent?.slice(0, 300),
        ipAddress: meta.ipAddress,
      },
      $push: { usedRefreshTokenHashes: tokenHash },
    },
    { new: true, runValidators: true },
  ).select("+refreshTokenHash +usedRefreshTokenHashes");

  if (!current) {
    // A token in the used-token history was presented again: revoke the family.
    const replayed = await AuthSession.findOne({
      usedRefreshTokenHashes: tokenHash,
    }).select("+usedRefreshTokenHashes");
    if (replayed && !replayed.revokedAt) {
      replayed.revokedAt = now;
      replayed.revokeReason = "REFRESH_TOKEN_REUSE";
      await replayed.save();
    }
    throw new AppError(
      401,
      "INVALID_REFRESH_TOKEN",
      "Refresh token is invalid or expired",
    );
  }

  const user = await User.findById(current.userId);
  if (!user || user.status !== "ACTIVE") {
    current.revokedAt = now;
    current.revokeReason = "ACCOUNT_INACTIVE";
    await current.save();
    throw new AppError(401, "SESSION_REVOKED", "Session is no longer valid");
  }

  return {
    accessToken: issueAccessToken(user.id, current.id),
    refreshToken: nextToken,
    user: publicUser(user),
  };
}

export async function revokeSession(
  sessionId: string,
  userId: string,
  reason = "LOGOUT",
) {
  await AuthSession.updateOne(
    { _id: sessionId, userId, revokedAt: null },
    { $set: { revokedAt: new Date(), revokeReason: reason } },
  );
}

export async function verifyAccessToken(token: string): Promise<AuthPrincipal> {
  let decoded: jwt.JwtPayload;
  try {
    decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, {
      algorithms: ["HS256"],
      issuer: ISSUER,
      audience: AUDIENCE,
    }) as jwt.JwtPayload;
  } catch {
    throw new AppError(
      401,
      "INVALID_ACCESS_TOKEN",
      "Access token is invalid or expired",
    );
  }
  if (!decoded.sub || typeof decoded.sid !== "string")
    throw new AppError(401, "INVALID_ACCESS_TOKEN", "Access token is invalid");

  const session = await AuthSession.findOne({
    _id: decoded.sid,
    userId: decoded.sub,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  });
  if (!session)
    throw new AppError(401, "SESSION_REVOKED", "Session is no longer valid");
  const user = await User.findById(decoded.sub);
  if (!user || user.status !== "ACTIVE")
    throw new AppError(401, "ACCOUNT_INACTIVE", "Account is not active");
  return {
    userId: user.id,
    sessionId: session.id,
    role: user.role,
    status: user.status,
    scope: {
      global: user.scope?.global ?? false,
      siteIds: user.scope?.siteIds ?? [],
      buildingIds: user.scope?.buildingIds ?? [],
      floorIds: user.scope?.floorIds ?? [],
      locationIds: user.scope?.locationIds ?? [],
    },
  };
}

function publicUser(user: any) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    scope: user.scope,
  };
}
