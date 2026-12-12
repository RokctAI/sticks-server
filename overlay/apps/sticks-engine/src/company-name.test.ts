import { beforeEach, describe, expect, it } from "vitest";
import type { SqlQuery } from "./plugin-draft-store.js";
import { companyName, forgetCompanyNames } from "./company-name.js";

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
});
