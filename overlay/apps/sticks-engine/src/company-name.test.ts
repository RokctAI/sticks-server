import { beforeEach, describe, expect, it } from "vitest";
import type { SqlQuery } from "./plugin-draft-store.js";
import { companyName, ensureSpaceNames, forgetCompanyNames } from "./company-name.js";

const q: SqlQuery = async (sql: string): Promise<unknown[]> =>
  sql.includes("JOIN sticks_tenant_pulsar") ? [{ url: "http://hub-app:8001", site: "platform.usesticks.com" }] : [];

describe("the company name comes from Pulsar, never the engine's own copy", () => {
  beforeEach(() => forgetCompanyNames());

  it("asks the tenant's Pulsar and keeps the answer for a few minutes", async () => {
    let calls = 0;
    const call = async () => (calls++, { ok: true, name: "Sticks Platforms" });
    expect(await companyName(q, "org-hub", "s", call, 0)).toBe("Sticks Platforms");
    expect(await companyName(q, "org-hub", "s", call, 60_000)).toBe("Sticks Platforms");
    expect(calls).toBe(1);
    await companyName(q, "org-hub", "s", call, 6 * 60_000);
    expect(calls).toBe(2);
  });

  it("answers empty when Pulsar has no company or fails", async () => {
    expect(await companyName(q, "a", "s", async () => ({ ok: false }), 0)).toBe("");
    expect(await companyName(q, "b", "s", async () => { throw new Error("down"); }, 0)).toBe("");
  });

  it("gives a space its company's name only when Pulsar says one that differs", async () => {
    const writes: unknown[][] = [];
    const db: SqlQuery = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
      if (sql.includes("JOIN sticks_tenant_pulsar")) return [{ url: "http://hub-app:8001", site: "sp.usesticks.com" }];
      if (sql.startsWith("SELECT t.org_id")) return [{ org: "o1", space: "s1", name: "Sticks" }];
      if (!sql.startsWith("WITH named")) return [];
      writes.push(p);
      return [{ id: p[0] }];
    };
    expect(await ensureSpaceNames(db, "s", async () => ({ ok: false }))).toBe(0);
    forgetCompanyNames();
    expect(await ensureSpaceNames(db, "s", async () => ({ ok: true, name: "Sticks" }))).toBe(0);
    forgetCompanyNames();
    expect(await ensureSpaceNames(db, "s", async () => ({ ok: true, name: "Sticks Platforms" }))).toBe(1);
    expect(writes).toEqual([["o1", "s1", "Sticks Platforms", "Sticks"]]);
  });
});
