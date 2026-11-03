import type { AuthPrincipal } from "../services/authService";

/** True only for an ADMIN whose backend-managed scope is explicitly global. */
export function isGlobalAdmin(auth: AuthPrincipal | undefined): boolean {
  return auth?.role === "ADMIN" && auth.scope.global === true;
}
