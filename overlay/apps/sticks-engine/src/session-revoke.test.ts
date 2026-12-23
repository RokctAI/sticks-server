import { describe, expect, it } from "vitest";
import { bearerIs, revokeSessions, SessionRevokeError } from "./session-revoke.js";
import { loadTenants } from "./tenants.js";

describe("session revoke (breach containment)", () => {
  it("deletes every session of one user", async () => {
    const seen: Array<{ sql: string; args: unknown[] }> = [];
    const query = (async (sql: string, args: unknown[] = []) => {
      seen.push({ sql, args });
      return [{ token: "a" }, { token: "b" }];
    }) as never;
    await expect(revokeSessions(query, { user: " u-42 " })).resolves.toBe(2);
    expect(seen[0]!.sql).toContain('WHERE "userId" = $1');
    expect(seen[0]!.args).toEqual(["u-42"]);
  });

  it("finds a person by their name at their Pulsar site, and nobody of another business", async () => {
    const ended: unknown[] = [];
    const row = (tenant: string, legacy = false) => ({
      tenant, site: `${tenant}.example.com`, org_id: `o-${tenant}`, space_id: `s-${tenant}`, public_key: "k", legacy, user_prefix: null, platform: legacy,
    });
    const query = (async (sql: string, args: unknown[] = []) => {
      if (sql.startsWith("SELECT * FROM sticks_tenants")) return args.length ? [] : [row("acme"), row("globex"), row("sp", true)];
      if (sql.startsWith("DELETE FROM session")) ended.push(args[0]);
      return [{ token: "a" }];
    }) as never;
    await loadTenants(query);
    await expect(revokeSessions(query, { site: "acme.example.com", user: "ann@x.co" })).resolves.toBe(1);
    await expect(revokeSessions(query, { site: "sp.example.com", user: "Administrator" })).resolves.toBe(1);
    expect(ended).toEqual(["acme/ann@x.co", "Administrator"]);
    await expect(revokeSessions(query, { site: "sp.example.com", user: "acme/ann@x.co" })).rejects.toMatchObject({ status: 400 });
    await expect(revokeSessions(query, { site: "nobody.example.com", user: "ann@x.co" })).rejects.toMatchObject({ status: 404 });
    expect(ended).toHaveLength(2);
  });

  it("deletes one session by token", async () => {
    const query = (async () => [{ token: "c" }]) as never;
    await expect(revokeSessions(query, { token: "tok" })).resolves.toBe(1);
  });

  it("refuses a request that names both or neither", async () => {
    const query = (async () => []) as never;
    await expect(revokeSessions(query, {})).rejects.toBeInstanceOf(SessionRevokeError);
    await expect(revokeSessions(query, { user: "u", token: "t" })).rejects.toBeInstanceOf(SessionRevokeError);
  });

  it("checks the engine secret as a bearer, and fails closed without one", () => {
    expect(bearerIs("Bearer abc", "abc")).toBe(true);
    expect(bearerIs("Bearer abd", "abc")).toBe(false);
    expect(bearerIs(undefined, "abc")).toBe(false);
    expect(bearerIs("Bearer ", undefined)).toBe(false);
  });
});
