import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/authenticate";
import {
  authenticatePassword,
  revokeSession,
  rotateRefreshToken,
} from "../services/authService";
import { AppError } from "../lib/errors";

export const authRoutes = Router();
const loginSchema = z
  .object({
    email: z.string().email().max(254),
    password: z.string().min(1).max(128),
  })
  .strict();
const refreshSchema = z
  .object({ refreshToken: z.string().min(40).max(200).optional() })
  .strict();
const refreshCookie = "cg_refresh";
const cookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "strict" as const,
  path: "/api/v1/auth",
  maxAge: 30 * 24 * 60 * 60 * 1000,
};

function isMobile(req: import("express").Request) {
  return req.header("x-client-type") === "mobile";
}
function setRefreshCookie(res: import("express").Response, token: string) {
  res.cookie(refreshCookie, token, cookieOptions);
}
function clearRefreshCookie(res: import("express").Response) {
  res.clearCookie(refreshCookie, { ...cookieOptions, maxAge: undefined });
}

// Account creation is intentionally not public. Users are provisioned by controlled administration.
authRoutes.post("/login", async (req, res, next) => {
  try {
    const body = loginSchema.parse(req.body);
    const result = await authenticatePassword(body.email, body.password, {
      userAgent: req.get("user-agent"),
      ipAddress: req.ip,
    });
    setRefreshCookie(res, result.refreshToken);
    res.json({
      data: {
        accessToken: result.accessToken,
        ...(isMobile(req) ? { refreshToken: result.refreshToken } : {}),
        user: result.user,
      },
    });
  } catch (err) {
    next(err);
  }
});

authRoutes.post("/refresh", async (req, res, next) => {
  try {
    const body = refreshSchema.parse(req.body ?? {});
    const token = isMobile(req)
      ? body.refreshToken
      : (req.cookies?.[refreshCookie] as string | undefined);
    if (!token)
      throw new AppError(
        401,
        "REFRESH_TOKEN_REQUIRED",
        "Refresh token is required",
      );
    const result = await rotateRefreshToken(token, {
      userAgent: req.get("user-agent"),
      ipAddress: req.ip,
    });
    setRefreshCookie(res, result.refreshToken);
    res.json({
      data: {
        accessToken: result.accessToken,
        ...(isMobile(req) ? { refreshToken: result.refreshToken } : {}),
        user: result.user,
      },
    });
  } catch (err) {
    next(err);
  }
});

authRoutes.post("/logout", authenticate, async (req, res, next) => {
  try {
    await revokeSession(req.auth!.sessionId, req.auth!.userId);
    clearRefreshCookie(res);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});


authRoutes.get("/sessions", authenticate, async (req, res, next) => {
  try {
    const { AuthSession } = await import("../models/AuthSession");
    const sessions = await AuthSession.find({
      userId: req.auth!.userId,
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    }).select("createdAt expiresAt userAgent ipAddress").sort({ createdAt: -1 }).lean();
    res.json({ data: sessions.map((s: any) => ({
      sessionId: String(s._id),
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      userAgent: s.userAgent,
      current: String(s._id) === req.auth!.sessionId,
    })) });
  } catch (err) { next(err); }
});

authRoutes.delete("/sessions/:sessionId", authenticate, async (req, res, next) => {
  try {
    const { AuthSession } = await import("../models/AuthSession");
    const result = await AuthSession.updateOne(
      { _id: req.params.sessionId, userId: req.auth!.userId, revokedAt: null },
      { $set: { revokedAt: new Date(), revokeReason: "USER_REVOKED" } },
    );
    if (!result.matchedCount) throw new AppError(404, "SESSION_NOT_FOUND", "Session not found");
    res.status(204).send();
  } catch (err) { next(err); }
});

authRoutes.post("/logout-all", authenticate, async (req, res, next) => {
  try {
    const { AuthSession } = await import("../models/AuthSession");
    await AuthSession.updateMany(
      { userId: req.auth!.userId, revokedAt: null },
      { $set: { revokedAt: new Date(), revokeReason: "LOGOUT_ALL" } },
    );
    clearRefreshCookie(res);
    res.status(204).send();
  } catch (err) { next(err); }
});

authRoutes.get("/me", authenticate, async (req, res, next) => {
  try {
    const { User } = await import("../models/User");
    const user = await User.findById(req.auth!.userId)
      .select("email displayName role scope status")
      .lean();
    if (!user)
      throw new AppError(401, "ACCOUNT_INACTIVE", "Account is not active");
    res.json({ data: user });
  } catch (err) {
    next(err);
  }
});
