import { describe, expect, it } from "vitest";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureStickAccounts, syncStickDirectors } from "./stick-account-ensure.js";
import { unseal } from "./stick-pulsar-accounts.js";

/** A tiny fake of the few queries the pass makes. */
function db(withPulsar = true) {
  const saved: Array<unknown[]> = [];
  const q: SqlQuery = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    if (/^\s*CREATE/.test(sql)) return [];
    if (sql.includes("LEFT JOIN sticks_pulsar_tokens")) return [{ id: "mandy", name: "Mandy", org: "org-hub" }];
    if (sql.includes("JOIN sticks_tenant_pulsar")) return withPulsar ? [{ url: "http://hub-app:8001", site: "platform.usesticks.com" }] : [];
    if (sql.includes("INSERT INTO sticks_pulsar_tokens")) saved.push(params);
    return [];
  };
  return { q, saved };
}

describe("every Stick gets its own Pulsar account (the hub's Sticks never go through signup)", () => {
  it("asks the Stick's tenant Pulsar and keeps the token sealed", async () => {
    const { q, saved } = db();
    let asked: Record<string, unknown> = {};
    const done = await ensureStickAccounts(q, "s3cret", async (target, body) => {
      asked = { ...body, url: "url" in target ? target.url : "" };
      return { ok: true, user: "mandy@sticks.local", token: "tok" };
    });
    expect(done).toEqual(["mandy"]);
    expect(asked).toEqual({ stick: "mandy", name: "Mandy", url: "http://hub-app:8001" });
    expect(saved[0]![1]).toBe("mandy@sticks.local");
    expect(unseal(saved[0]![2] as string, "s3cret")).toBe("tok");
  });

  it("asks for an account with nothing open for a Stick that waits for its owner's yes", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const call = async (_t: unknown, body: Record<string, unknown>) => (asked.push(body), { ok: true, user: "mandy@sticks.local", token: "tok" });
    await ensureStickAccounts(db().q, "s", call, undefined, async (stick) => stick === "mandy");
    await ensureStickAccounts(db().q, "s", call, undefined, async () => false);
    expect(asked).toEqual([{ stick: "mandy", name: "Mandy", waiting: true }, { stick: "mandy", name: "Mandy" }]);
  });

  it("keeps nothing when Pulsar says no, and asks nobody when the tenant has no Pulsar", async () => {
    const refused = db();
    expect(await ensureStickAccounts(refused.q, "s", async () => ({ ok: false, reason: "disabled" }))).toEqual([]);
    expect(refused.saved).toEqual([]);
    let called = false;
    const none = db(false);
    expect(await ensureStickAccounts(none.q, "s", async () => ((called = true), { ok: true }))).toEqual([]);
    expect(called).toBe(false);
  });
});

describe("the right people may direct each Stick", () => {
  it("sends each Stick's name and its organization's people, and skips Sticks with nobody or no Pulsar", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const q: SqlQuery = async (sql: string): Promise<unknown[]> => {
      if (/^\s*CREATE/.test(sql)) return [];
      if (sql.includes("LEFT JOIN LATERAL"))
        return [
          { id: "watch", name: "Market watch", org: "org-hub", people: ["ray@example.com"] },
          { id: "lonely", name: "Lonely", org: "org-hub", people: null },
        ];
      if (sql.includes("JOIN sticks_tenant_pulsar")) return [{ url: "http://hub-app:8001", site: "platform.usesticks.com" }];
      return [];
    };
    const done = await syncStickDirectors(q, "s", async (_t, body) => (asked.push(body), { ok: true, directors: body.directors }));
    expect(done).toEqual(["watch"]);
    expect(asked).toEqual([{ stick: "watch", name: "Market watch", directors: ["ray@example.com"] }]);
  });
});
