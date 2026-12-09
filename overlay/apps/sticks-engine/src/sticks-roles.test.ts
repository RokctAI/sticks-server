import { describe, expect, it } from "vitest";
import { GUEST_ROLE, senderFromTenantSite, STICKS_ROLE_MAP } from "./sticks-roles.js";

describe("what Sticks feeds the hub-token SDK", () => {
  it("expects the tenant's site as the sender (settled 11-15)", () => {
    expect(senderFromTenantSite("  sticks-acme.example  ")).toEqual({ kind: "site", id: "sticks-acme.example" });
    expect(() => senderFromTenantSite("   ")).toThrow();
  });
  it("maps the four Sticks roles; Guest reads only", () => {
    expect(STICKS_ROLE_MAP).toEqual({
      "Sticks Owner": "owner", "Sticks Admin": "admin", "Sticks Member": "member", "Sticks Guest": "member",
    });
    expect(GUEST_ROLE).toBe("Sticks Guest");
  });
});
