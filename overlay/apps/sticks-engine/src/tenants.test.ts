import { describe, expect, it } from "vitest";
import { engineUserId, reserveTenant, knownTenant, registerLegacyTenant, registerTenant, TenantConflictError, tenantBySite } from "./tenants.js";

const KEY_A = "A".repeat(43) + "=";
const KEY_B = "B".repeat(43) + "=";

function db() {
  const t = { orgs: [] as Record<string, unknown>[], spaces: [] as Record<string, unknown>[], tenants: [] as Record<string, unknown>[], reserved: [] as Record<string, unknown>[] };
  const q = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
    if (sql.startsWith("CREATE")) return [];
    if (sql.startsWith("INSERT INTO organization")) return void t.orgs.push({ id: p[0], name: p[1], slug: p[2] }), [];
    if (sql.startsWith("INSERT INTO spaces")) return void t.spaces.push({ id: p[0], org: p[1], name: p[2] }), [];
    if (sql.startsWith("UPDATE organization SET name")) return void t.orgs.filter((r) => r.id === p[0]).forEach((r) => (r.name = p[1])), [];
    if (sql.startsWith("UPDATE spaces SET name")) return void t.spaces.filter((r) => r.id === p[0]).forEach((r) => (r.name = p[1])), [];
    if (sql.startsWith("INSERT INTO sticks_tenants")) {
      const legacy = sql.includes("true");
      const i = t.tenants.findIndex((r) => r.tenant === p[0]);
      const row = { tenant: p[0], site: p[1], org_id: p[2], space_id: p[3], public_key: p[4], legacy };
      if (i >= 0) t.tenants[i] = { ...t.tenants[i], site: p[1], public_key: p[4] };
      else t.tenants.push(row);
      return [];
    }
    if (sql.startsWith("INSERT INTO sticks_reserved_tenants")) return void t.reserved.push({ tenant: p[0], site: p[1], org_id: p[2], space_id: p[3] }), [];
    if (sql.startsWith("DELETE FROM sticks_reserved_tenants")) return void (t.reserved = t.reserved.filter((r) => r.tenant !== p[0])), [];
    if (sql.includes("FROM sticks_reserved_tenants WHERE tenant = $1 AND site = $2")) return t.reserved.filter((r) => r.tenant === p[0] && r.site === p[1]);
    if (sql.includes("FROM sticks_reserved_tenants WHERE tenant = $1 OR site = $2")) return t.reserved.filter((r) => r.tenant === p[0] || r.site === p[1]);
    if (sql.startsWith("UPDATE sticks_tenants")) return void (t.tenants.find((r) => r.tenant === p[0])!.public_key = p[1]), [];
    if (sql.includes("WHERE tenant = $1 OR site = $2")) return t.tenants.filter((r) => r.tenant === p[0] || r.site === p[1]);
    if (sql.includes("WHERE site = $1")) return t.tenants.filter((r) => r.site === p[0]);
    if (sql === "SELECT * FROM sticks_tenants") return t.tenants;
    throw new Error(`unexpected: ${sql}`);
  };
  return { q, t };
}

describe("many tenants in one engine", () => {
  it("gives each tenant its own organization and space, found by its signing site", async () => {
    const { q, t } = db();
    const a = await registerTenant(q, { tenant: "acme", site: "acme.rokct.ai", company: "Acme", publicKey: KEY_A });
    const b = await registerTenant(q, { tenant: "beta", site: "beta.rokct.ai", company: "Beta", publicKey: KEY_B });
    expect(a.orgId).not.toBe(b.orgId);
    expect(a.spaceId).not.toBe(b.spaceId);
    expect(t.orgs).toHaveLength(2);
    expect((await tenantBySite(q, "beta.rokct.ai"))!.publicKey).toBe(KEY_B);
    expect(await tenantBySite(q, "nobody.rokct.ai")).toBeUndefined();
    // Sign-in reads from memory, so a token from an unknown site costs no database call.
    expect(knownTenant("acme.rokct.ai")!.orgId).toBe(a.orgId);
    expect(knownTenant("nobody.rokct.ai")).toBeUndefined();
  });

  it("registering again under a new company name renames the organization and space", async () => {
    const { q, t } = db();
    await registerTenant(q, { tenant: "hub", site: "platform.usesticks.com", company: "Sticks", publicKey: KEY_A });
    await registerTenant(q, { tenant: "hub", site: "platform.usesticks.com", company: "Sticks Platforms", publicKey: KEY_A });
    expect(t.orgs.map((o) => o.name)).toEqual(["Sticks Platforms"]);
    expect(t.spaces.map((x) => x.name)).toEqual(["Sticks Platforms"]);
  });

  it("registering again with the same key is harmless; another key, name or site is refused", async () => {
    const { q, t } = db();
    const a = await registerTenant(q, { tenant: "acme", site: "acme.rokct.ai", company: "Acme", publicKey: KEY_A });
    const again = await registerTenant(q, { tenant: "acme", site: "acme.rokct.ai", company: "Acme", publicKey: KEY_A });
    expect(again.orgId).toBe(a.orgId);
    expect(t.orgs).toHaveLength(1);
    // Another key for an existing tenant is refused and the old key still stands.
    await expect(registerTenant(q, { tenant: "acme", site: "acme.rokct.ai", company: "Acme", publicKey: KEY_B })).rejects.toThrow(TenantConflictError);
    expect(knownTenant("acme.rokct.ai")!.publicKey).toBe(KEY_A);
    expect((await tenantBySite(q, "acme.rokct.ai"))!.publicKey).toBe(KEY_A);
    await expect(registerTenant(q, { tenant: "evil", site: "acme.rokct.ai", company: "E", publicKey: KEY_A })).rejects.toThrow(/another tenant/);
    await expect(registerTenant(q, { tenant: "acme", site: "evil.rokct.ai", company: "E", publicKey: KEY_A })).rejects.toThrow(/another tenant/);
  });

  it("user ids carry the tenant, except the original one-tenant setup", async () => {
    const { q } = db();
    await registerLegacyTenant(q, "old", "old.rokct.ai", "org0", "space0", KEY_A);
    const old = (await tenantBySite(q, "old.rokct.ai"))!;
    const fresh = await registerTenant(q, { tenant: "acme", site: "acme.rokct.ai", company: "Acme", publicKey: KEY_B });
    expect(engineUserId(old, "Administrator")).toBe("Administrator");
    expect(engineUserId(fresh, "Administrator")).toBe("acme/Administrator");
  });

  it("refuses bad input", async () => {
    const { q } = db();
    await expect(registerTenant(q, { tenant: "a b", site: "x", company: "C", publicKey: KEY_A })).rejects.toThrow();
    await expect(registerTenant(q, { tenant: "a", site: "x", company: "C", publicKey: "short" })).rejects.toThrow();
  });
});

describe("org reserved at signup", () => {
  it("registerTenant adopts the reserved org and drops the reservation", async () => {
    const { q, t } = db();
    const r = await reserveTenant(q, { tenant: "acme", site: "acme_site", company: "Acme" });
    expect(await reserveTenant(q, { tenant: "acme", site: "acme_site", company: "Acme" })).toEqual(r);
    const reg = await registerTenant(q, { tenant: "acme", site: "acme_site", company: "Acme", publicKey: KEY_A });
    expect(reg.orgId).toBe(r.orgId);
    expect(t.orgs).toHaveLength(1);
    expect(t.reserved).toHaveLength(0);
  });
  it("refuses a reservation for another tenant's site", async () => {
    const { q } = db();
    await reserveTenant(q, { tenant: "acme", site: "acme_site", company: "Acme" });
    await expect(reserveTenant(q, { tenant: "evil", site: "acme_site", company: "Evil" })).rejects.toThrow(/another tenant/);
  });
});
