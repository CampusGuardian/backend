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
    console.log(req.body)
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
