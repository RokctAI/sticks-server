import { describe, expect, it } from "vitest";
import type { SqlQuery } from "./plugin-draft-store.js";
import { closeGoneAccounts } from "./stick-account-close.js";

/** A tiny fake of the few queries the pass makes; the real ones run in stick-account-close-db.test.ts. */
function db(gone: string[], orgs: Array<{ org: string; url?: string }>) {
  const dropped: string[][] = [];
  const q: SqlQuery = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    if (sql.startsWith("SELECT t.stick_id")) return gone.map((stick_id) => ({ stick_id }));
    if (sql.startsWith("SELECT org_id FROM sticks_tenants")) return orgs.map(({ org }) => ({ org_id: org }));
    if (sql.includes("JOIN sticks_tenant_pulsar")) return orgs.filter((o) => o.org === params[0] && o.url).map((o) => ({ url: o.url, site: `${o.org}.usesticks.com` }));
    if (sql.startsWith("DELETE FROM sticks_pulsar_tokens")) dropped.push(params[0] as string[]);
    return [];
  };
  return { q, dropped };
}

describe("accounts of Sticks that are gone", () => {
  it("asks nobody when no Stick is gone", async () => {
    let called = 0;
    expect(await closeGoneAccounts(db([], [{ org: "acme", url: "http://hub:8001" }]).q, "s", async () => (called++, { ok: true, closed: [] }))).toEqual([]);
    expect(called).toBe(0);
  });

  it("asks each business only about those that no other one had", async () => {
    const { q, dropped } = db(["a", "b"], [{ org: "acme", url: "http://hub:8001" }, { org: "bare" }, { org: "globex", url: "http://hub:8001" }, { org: "last", url: "http://hub:8001" }]);
    const asked: unknown[] = [];
    const done = await closeGoneAccounts(q, "s", async (target, body) => {
      asked.push(["site" in target && target.site, body.sticks]);
      return { ok: true, closed: asked.length === 1 ? ["b"] : ["a", "b", "not-asked", 7] };
    });
    expect(asked).toEqual([["acme.usesticks.com", ["a", "b"]], ["globex.usesticks.com", ["a"]]]);
    expect(done).toEqual(["b", "a"]);
    expect(dropped).toEqual([["b"], ["a"]]);
  });

  it("drops nothing when no business could be asked, or one answered with something else", async () => {
    const none = db(["a"], [{ org: "bare" }]);
    expect(await closeGoneAccounts(none.q, "s", async () => ({ ok: true, closed: ["a"] }))).toEqual([]);
    const odd = db(["a"], [{ org: "acme", url: "http://hub:8001" }]);
    const said: string[] = [];
    expect(await closeGoneAccounts(odd.q, "s", async () => ({ ok: true }), (msg) => said.push(msg))).toEqual([]);
    expect([none.dropped, odd.dropped]).toEqual([[], []]);
    expect(said).toHaveLength(1);
  });
});
