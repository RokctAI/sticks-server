import { describe, expect, it } from "vitest";
import { COMPANY_TEMPLATES_PATH } from "./company-templates.js";
import { closeOnboardingSession, endOnboardingSession, openOnboardingSession, sessionByKey, sessionByStick, sessionSpawnKey, setSessionStick, sweepFinishedSessions, validSessionKey, keepAsChiefOfStaff, CHIEF_OF_STAFF_INSTRUCTIONS, WORKING_HOURS_ASK, VAT_REGISTRATION_ASK, CHIEF_OF_STAFF_SPAWN_KEY, ONBOARDING_SUMMARY_PATH, ONBOARDING_HEALTH_CHECK } from "./onboarding-sessions.js";

function fakeDb() {
  const rows = new Map<string, { token: string; stick_id: string | null }>();
  const query = async (sql: string, v: unknown[] = []) => {
    if (sql.startsWith("CREATE")) return [];
    if (sql.startsWith("SELECT key")) return [...rows].filter(([, r]) => r.token === v[0]).map(([key]) => ({ key }));
    if (sql.startsWith("INSERT")) rows.set(String(v[0]), { token: String(v[1]), stick_id: null });
    if (sql.startsWith("UPDATE")) rows.get(String(v[0]))!.stick_id = String(v[1]);
    if (sql.startsWith("SELECT token")) return rows.has(String(v[0])) ? [rows.get(String(v[0]))] : [];
    if (sql.startsWith("DELETE")) rows.delete(String(v[0]));
    return [];
  };
  return { rows, query };
}

describe("onboarding sessions in the hub's engine", () => {
  it("gives each signup its own key and token, and the same key for a token seen again", async () => {
    const db = fakeDb();
    const a = await openOnboardingSession(db.query, "tok-a");
    const b = await openOnboardingSession(db.query, "tok-b");
    expect(validSessionKey(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(await openOnboardingSession(db.query, "tok-a")).toBe(a);
    await setSessionStick(db.query, a, "stick-a");
    expect(await sessionByKey(db.query, a)).toEqual({ token: "tok-a", stickId: "stick-a" });
    expect(await sessionByKey(db.query, b)).toEqual({ token: "tok-b", stickId: undefined });
  });

  it("forgets a closed session and refuses a bad key", async () => {
    const db = fakeDb();
    const a = await openOnboardingSession(db.query, "tok");
    await closeOnboardingSession(db.query, a);
    expect(await sessionByKey(db.query, a)).toBeUndefined();
    expect(await sessionByKey(db.query, "short")).toBeUndefined();
  });

  it("refuses a missing token", async () => {
    await expect(openOnboardingSession(fakeDb().query, "")).rejects.toThrow();
  });
});

describe("a signup's onboarding on the hub", () => {
  it("finds the session by the Stick's id, and ending it deletes the Stick, organization and user", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const query = async (sql: string, v: unknown[] = []) => {
      calls.push([sql, v]);
      if (sql.startsWith("SELECT key, token")) return v[0] === "stick-1" ? [{ key: "k".repeat(32), token: "tok" }] : [];
      if (sql.startsWith("SELECT org_id")) return [{ org_id: "org-1", user_id: "onboarding-u" }];
      if (sql.startsWith(`SELECT id FROM bots`)) return [{ id: "stick-1" }];
      if (sql.startsWith("SELECT to_regclass")) return [{ ok: false }];
      return [];
    };
    expect(await sessionByStick(query, "stick-1")).toEqual({ key: "k".repeat(32), token: "tok" });
    expect(await sessionByStick(query, "other")).toBeUndefined();
    await endOnboardingSession(query, "k".repeat(32));
    const ran = calls.map(([sql, v]) => `${sql.split(" WHERE")[0]} ${JSON.stringify(v)}`);
    expect(ran).toContain(`SELECT id FROM bots ["${sessionSpawnKey("k".repeat(32))}"]`);
    expect(ran).toContain(`DELETE FROM bots ["stick-1"]`);
    expect(ran).toContain(`DELETE FROM organization ["org-1"]`);
    expect(ran).toContain(`DELETE FROM "user" ["onboarding-u"]`);
    expect(ran.some((r) => r.startsWith("DELETE FROM sticks_onboarding_sessions"))).toBe(true);
  });

  it("gives each signup's Stick a spawn key that keeps the onboarding prefix (which turns its tools on)", () => {
    expect(sessionSpawnKey("abc").startsWith("sticks-onboarding")).toBe(true);
  });
});

describe("sweeping finished signups", () => {
  it("ends each signup that finished before the cut-off", async () => {
    const ran: string[] = [];
    const query = async (sql: string, v: unknown[] = []) => {
      ran.push(sql.split(" WHERE")[0] + " " + JSON.stringify(v));
      if (sql.startsWith("SELECT key FROM sticks_onboarding_sessions WHERE finished_at")) return [{ key: "a".repeat(32) }];
      if (sql.startsWith("SELECT org_id")) return [{ org_id: "org-a", user_id: "u-a" }];
      if (sql.startsWith("SELECT id FROM bots")) return [];
      return [];
    };
    expect(await sweepFinishedSessions(query, new Date("2026-12-06T10:00:00Z"))).toBe(1);
    expect(ran).toContain(`DELETE FROM organization ["org-a"]`);
    expect(ran).toContain(`DELETE FROM "user" ["u-a"]`);
  });
});

describe("keepAsChiefOfStaff", () => {
  const fake = () => {
    const calls: Array<{ sql: string; p: unknown[] }> = [];
    const q = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
      calls.push({ sql, p });
      if (sql.includes("FROM bots WHERE id")) return [{ spaceId: "sp1", userId: "u1" }];
      return [];
    };
    return { q, calls };
  };
  const chat = async () => [{ role: "user", blocks: [{ kind: "text", text: "We sell shoes" }] }];
  it("writes one summary and keeps the Stick with AI", async () => {
    const { q, calls } = fake();
    const now = new Date("2026-12-07T00:00:00Z");
    const prompts: string[] = [];
    await keepAsChiefOfStaff(q, "b1", true, { summarise: async (p) => (prompts.push(p), "- sells shoes"), readChat: chat }, now);
    expect(prompts[0]).toContain("user: We sell shoes");
    const mem = calls.find((c) => c.sql.includes("INSERT INTO memory_documents"))!;
    expect(mem.p).toContain(ONBOARDING_SUMMARY_PATH);
    expect(mem.p).toContain("- sells shoes");
    const upd = calls.find((c) => c.sql.startsWith("UPDATE bots"))!;
    // The onboarding instructions go too: they name tools the chief of staff no longer has.
    expect(upd.p).toEqual(["b1", `${CHIEF_OF_STAFF_SPAWN_KEY}:b1`, [], null, now, CHIEF_OF_STAFF_INSTRUCTIONS]);
  });
  it("gives the chief of staff the company templates to offer, never picking one itself", async () => {
    const { q, calls } = fake();
    await keepAsChiefOfStaff(q, "b1", true, undefined, new Date("2026-12-10T00:00:00Z"));
    const doc = calls.find((c) => c.sql.includes("INSERT INTO memory_documents") && c.p.includes(COMPANY_TEMPLATES_PATH))!;
    expect(String(doc.p[5])).toContain("Influencer business");
    expect(CHIEF_OF_STAFF_INSTRUCTIONS).toContain("Never pick one for them");
    expect(CHIEF_OF_STAFF_INSTRUCTIONS).toContain(COMPANY_TEMPLATES_PATH);
  });
  it("asks the business's hours once and fills in the default week until then (Ray 2026-12-20)", async () => {
    const calls: Array<{ sql: string; p: unknown[] }> = [];
    const q = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
      calls.push({ sql, p });
      if (sql.includes("FROM bots WHERE id")) return [{ spaceId: "sp1", userId: "u1" }];
      if (sql.includes('s."organizationId" AS org FROM bots b')) return [{ org: "o1" }];
      if (sql.includes("INSERT INTO sticks_company_hours")) return [{ org_id: "o1" }];
      return [];
    };
    await keepAsChiefOfStaff(q, "b1", true, undefined, new Date("2026-12-20T00:00:00Z"));
    const filled = calls.find((c) => c.sql.includes("INSERT INTO sticks_company_hours"))!;
    expect(filled.sql).toContain("DO NOTHING");
    expect(filled.p[0]).toBe("o1");
    expect(JSON.parse(String(filled.p[1]))).toEqual({ tz: "Africa/Johannesburg", days: { mon: [["08:00", "17:00"]], tue: [["08:00", "17:00"]], wed: [["08:00", "17:00"]], thu: [["08:00", "17:00"]], fri: [["08:00", "17:00"]] } });
    expect(CHIEF_OF_STAFF_INSTRUCTIONS).toContain(WORKING_HOURS_ASK);
    expect(WORKING_HOURS_ASK).toContain("company_hours");
    expect(WORKING_HOURS_ASK).toContain("ask once");
  });
  it("tells the chief of staff that VAT applies only to a business registered for VAT (Ray 2026-12-20)", () => {
    expect(CHIEF_OF_STAFF_INSTRUCTIONS).toContain(VAT_REGISTRATION_ASK);
    expect(VAT_REGISTRATION_ASK).toContain("only when it is registered for VAT");
    expect(VAT_REGISTRATION_ASK).toContain("no input VAT claimed");
    expect(VAT_REGISTRATION_ASK).toContain("only on the owner's word");
  });
  it("archives, never deletes, on a plan without AI", async () => {
    const { q, calls } = fake();
    const now = new Date("2026-12-07T00:00:00Z");
    await keepAsChiefOfStaff(q, "b1", false, { summarise: async () => "x", readChat: chat }, now);
    expect(calls.some((c) => c.sql.includes("memory_documents") || c.sql.startsWith("DELETE"))).toBe(false);
    expect(calls.find((c) => c.sql.startsWith("UPDATE bots"))!.p[3]).toBe(now);
  });
});

describe("onboarding health check (Engram lessons, 2026-12-13)", () => {
  it("asks for known or not yet known on each item, never a guess, cash first", () => {
    expect(ONBOARDING_HEALTH_CHECK).toContain("never a guess");
    for (const item of ["cost per unit", "cash in the bank", "contracts", "privacy notice", "tax registrations", "offer", "plan"])
      expect(ONBOARDING_HEALTH_CHECK).toContain(item);
    expect(ONBOARDING_HEALTH_CHECK).toContain("cash before everything");
  });
});
