import type { Request, Response, NextFunction } from "express";
import { verifyAccessToken, type AuthPrincipal } from "../services/authService";
import { AppError } from "../lib/errors";
import { isGlobalAdmin } from "../auth/globalAdmin";

declare global {
  namespace Express {
    interface Request {
      auth?: AuthPrincipal;
    }
  }
}

export async function authenticate(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  try {
    const header = req.header("authorization");
    if (!header?.startsWith("Bearer "))
      throw new AppError(
        401,
        "AUTHENTICATION_REQUIRED",
        "Authentication is required",
      );
    req.auth = await verifyAccessToken(header.slice(7));
    next();
  } catch (err) {
    next(err);
  }
}

export function requireRoles(...roles: AuthPrincipal["role"][]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth)
      return next(
        new AppError(
          401,
          "AUTHENTICATION_REQUIRED",
          "Authentication is required",
        ),
      );
    if (!roles.includes(req.auth.role))
      return next(
        new AppError(
          403,
          "FORBIDDEN",
          "You are not permitted to perform this action",
        ),
      );
    next();
  };
}

export function deviceScopeFilter(auth: AuthPrincipal) {
  if (auth.role === "ADMIN" && auth.scope.global) return {};
  const clauses: Record<string, unknown>[] = [];
  if (auth.scope.siteIds.length)
    clauses.push({ siteId: { $in: auth.scope.siteIds } });
  if (auth.scope.buildingIds.length)
    clauses.push({ buildingId: { $in: auth.scope.buildingIds } });
  if (auth.scope.floorIds.length)
    clauses.push({ floorId: { $in: auth.scope.floorIds } });
  if (auth.scope.locationIds.length)
    clauses.push({ locationId: { $in: auth.scope.locationIds } });
  return clauses.length ? { $and: clauses } : { _id: null };
}

/** Global registry mutations and listings are reserved for globally scoped admins. */
export function requireGlobalAdmin(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  if (!req.auth)
    return next(
      new AppError(
        401,
        "AUTHENTICATION_REQUIRED",
        "Authentication is required",
      ),
    );
  if (!isGlobalAdmin(req.auth)) {
    return next(
      new AppError(
        403,
        "GLOBAL_ADMIN_REQUIRED",
        "A globally scoped administrator is required",
      ),
    );
  }
  next();
}
