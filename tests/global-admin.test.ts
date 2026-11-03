import { describe, expect, it } from "vitest";
import { isGlobalAdmin } from "../src/authz/globalAdmin";
import type { AuthPrincipal } from "../src/services/authService";

const principal = (role: AuthPrincipal["role"], global: boolean): AuthPrincipal => ({
  userId: "u1", sessionId: "s1", role, status: "ACTIVE",
  scope: { global, siteIds: [], buildingIds: [], floorIds: [], locationIds: [] }
});

describe("global registry authorization", () => {
  it("allows only ADMIN with explicit global scope", () => {
    expect(isGlobalAdmin(principal("ADMIN", true))).toBe(true);
    expect(isGlobalAdmin(principal("ADMIN", false))).toBe(false);
    expect(isGlobalAdmin(principal("MANAGER", true))).toBe(false);
    expect(isGlobalAdmin(undefined)).toBe(false);
  });
});
