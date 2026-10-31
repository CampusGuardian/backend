import { describe, expect, it } from "vitest";
import { deviceScopeFilter } from "../../src/middleware/authenticate";
import type { AuthPrincipal } from "../../src/services/authService";

const principal = (scope: Partial<AuthPrincipal["scope"]>): AuthPrincipal => ({
  userId: "user-1",
  sessionId: "session-1",
  role: "MANAGER",
  status: "ACTIVE",
  scope: {
    global: false,
    siteIds: [],
    buildingIds: [],
    floorIds: [],
    locationIds: [],
    ...scope,
  },
});

describe("deviceScopeFilter", () => {
  it("denies access when no resource scope is assigned", () => {
    expect(deviceScopeFilter(principal({}))).toEqual({ _id: null });
  });
  it("limits a user to explicitly assigned location IDs", () => {
    expect(
      deviceScopeFilter(principal({ locationIds: ["ROOM-101", "ROOM-102"] })),
    ).toEqual({
      $and: [{ locationId: { $in: ["ROOM-101", "ROOM-102"] } }],
    });
  });
  it("allows global access only to an explicitly global administrator", () => {
    expect(
      deviceScopeFilter({ ...principal({ global: true }), role: "ADMIN" }),
    ).toEqual({});
    expect(deviceScopeFilter(principal({ global: true }))).toEqual({
      _id: null,
    });
  });
  it("intersects assigned hierarchy scopes instead of broadening access", () => {
    expect(
      deviceScopeFilter(
        principal({ siteIds: ["SITE-1"], floorIds: ["FLOOR-2"] }),
      ),
    ).toEqual({
      $and: [
        { siteId: { $in: ["SITE-1"] } },
        { floorId: { $in: ["FLOOR-2"] } },
      ],
    });
  });
});
