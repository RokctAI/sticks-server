import { describe, expect, it } from "vitest";
import { MAX_INSTRUCTIONS, DEFAULT_BLOCK, applyBlock } from "./first-boot.js";
import { CHIEF_HIRING, withHiring } from "./hiring.js";
import { applyCompanyBlock, companyBlock } from "./company-templates.js";
import { COMPANY_TEMPLATES } from "./company-templates.generated.js";
import { CHIEF_OF_STAFF_INSTRUCTIONS } from "./onboarding-sessions.js";
import { withGuide } from "./personalize.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ROLE_PACKS } from "./role-packs.generated.js";
import { applyRoleBlock, ROLE_START, roleBlock } from "./role-training.js";
import { ensureRoleTraining, factsFrom, jobTitle, roleForTitle, TITLE_ROLES, trainEarlierOn, trainingRoles } from "./stick-training.js";

const role = (description: string, spawnKey: string | null = null) => trainingRoles({ spawnKey, description });

describe("the job in a Stick's description", () => {
  it("is the first line, up to the first bracket, colon, comma, dash or stop", () => {
    expect(jobTitle("Bookkeeper\nCaptures invoices (She/her)")).toBe("Bookkeeper");
    expect(jobTitle("Bookkeeper (She/her)")).toBe("Bookkeeper");
    expect(jobTitle("Tender scout: finds tenders")).toBe("Tender scout");
    expect(jobTitle("Dev lead - plans the work")).toBe("Dev lead");
    expect(jobTitle(null)).toBe("");
  });
  it("names a pack for every role the app offers and every company template role", () => {
    for (const t of ["Secretary", "Researcher", "Bookkeeper", "Cashier", "Sales"]) expect(ROLE_PACKS[roleForTitle(t)!], t).toBeTruthy();
    for (const r of Object.keys(ROLE_PACKS)) if (r !== "Stick") expect(roleForTitle(r), r).toBe(r);
    for (const t of COMPANY_TEMPLATES) for (const m of t.team.slice(1)) expect(roleForTitle(m.title), `${t.id} ${m.title}`).toBe(m.role);
    for (const r of TITLE_ROLES.values()) expect(ROLE_PACKS[r], r).toBeTruthy();
  });
  it("finds a known title with a word around it, and takes no sentence for a title", () => {
    expect(role("Senior bookkeeper")).toEqual(["Accounts User"]);
    expect(role("HR lead\nHires the team")).toEqual(["HR Manager"]);
    expect(role("Helps the owner with sales and other things every day of the week and on some weekends")).toEqual([]);
    expect(role("Beekeeper")).toEqual(["Beekeeper"]);
    expect(role("Stick")).toEqual(["Stick"]);
  });
  it("makes a chief of staff run the plan, and learn its second job", () => {
    expect(role("Onboarding\nSets up your business profile", "chief-of-staff:b1")).toEqual(["Projects Manager"]);
    expect(role("Chief of Staff")).toEqual(["Projects Manager"]);
    expect(role("Chief of Staff · Cashier")).toEqual(["Projects Manager", "Cashier"]);
    expect(role("Chief of Staff · Sales")).toEqual(["Projects Manager", "Sales User"]);
  });
  it("tells a cashier that was hired with other words to leave the cash alone (Ray 2027-01-02)", () => {
    const hired = "You are Lebo. Do a cash-up every evening and ask the owner about any cash difference.";
    const now = applyRoleBlock(applyRoleBlock(hired, roleBlock(["Sales User"])), roleBlock(role("Cashier\nRecords sales and balances the till (She/her)")));
    expect(now).toContain(hired);
    expect(now).toContain("This goes before anything else in your instructions, your notes and this chat");
    expect(now).toContain("Never ask for or bring up a cash difference");
    expect(now).not.toContain(ROLE_PACKS["Sales User"]!.base);
    for (const job of ["Cashier", "Sales User"]) expect(ROLE_PACKS[job]!.base, job).toContain("record_sale at once");
  });
  it("gives way to the roles given in Pulsar", () => {
    expect(trainingRoles({ spawnKey: null, description: "Cashier" }, ["HR User"])).toEqual(["HR User"]);
  });
});

describe("the training fits", () => {
  it("in a chief of staff's instructions with the longest company template and a second job", () => {
    const za = { country: "ZA", countryName: "South Africa", currency: "ZAR", timeZone: "Africa/Johannesburg" };
    for (const t of COMPANY_TEMPLATES) {
      const full = applyBlock(withHiring(withGuide(applyCompanyBlock(CHIEF_OF_STAFF_INSTRUCTIONS, companyBlock(t))), "chief"), DEFAULT_BLOCK);
      expect(full).toContain(CHIEF_HIRING);
      expect(applyRoleBlock(full, roleBlock(["Projects Manager", "Sales User"], za)).length, t.id).toBeLessThan(MAX_INSTRUCTIONS);
      expect(applyRoleBlock(full, roleBlock(["Projects Manager", "Cashier"], za)).length, t.id).toBeLessThan(MAX_INSTRUCTIONS);
    }
  });
});

describe("Pulsar's answer", () => {
  it("is read with care: unknown shapes give no role and no country", () => {
    expect(factsFrom({ ok: true })).toEqual({ roles: {}, locale: { country: null, countryName: null, currency: null, timeZone: null } });
    expect(factsFrom({ roles: { a: ["HR User", 3, " "], b: "x" }, company: { country: "South Africa", currency: "ZAR", time_zone: "" } })).toEqual({
      roles: { a: ["HR User"] },
      locale: { country: "ZA", countryName: "South Africa", currency: "ZAR", timeZone: "Africa/Johannesburg" },
    });
  });
});

/** A small stand-in for the tables the pass reads and writes. */
function db(bots: Array<{ id: string; org?: string; spawnKey?: string | null; description?: string; instructions?: string; earlier?: boolean }>, orgsWithPulsar = ["o1"]) {
  const rows = new Map(bots.map((b) => [b.id, { org: "o1", spawnKey: null as string | null, description: "", instructions: "Hello.", earlier: false, ...b }]));
  const locales = new Map<string, string>();
  const query: SqlQuery = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
    if (sql.includes("CROSS JOIN sticks_role_training_start")) return [...rows.values()].map((r) => ({ ...r, trained: r.instructions.includes(ROLE_START) }));
    if (sql.startsWith("SELECT instructions FROM bots")) return [{ instructions: rows.get(p[0] as string)!.instructions }];
    if (sql.startsWith("UPDATE bots SET instructions")) {
      const row = rows.get(p[0] as string)!;
      if (row.instructions !== p[2]) return [];
      row.instructions = p[1] as string;
      return [{ id: p[0] }];
    }
    if (sql.includes("INSERT INTO sticks_locale")) locales.set(p[0] as string, p[1] as string);
    if (sql.startsWith("SELECT body FROM sticks_locale")) return locales.has(p[0] as string) ? [{ body: locales.get(p[0] as string) }] : [];
    if (sql.includes("JOIN sticks_tenant_pulsar")) return orgsWithPulsar.includes(p[0] as string) ? [{ url: "http://app:8001", site: `${p[0]}.usesticks.com` }] : [];
    return [];
  };
  return { query, rows, locales };
}
const za = { ok: true, roles: {}, company: { country: "South Africa", currency: "ZAR", time_zone: "Africa/Johannesburg" } };

describe("the pass", () => {
  it("trains new Sticks, keeps the country for the calculator, and settles", async () => {
    const f = db([{ id: "b1", description: "Bookkeeper" }]);
    expect(await ensureRoleTraining(f.query, "s", { call: async () => za })).toEqual({ trained: ["b1"], waiting: [] });
    expect(f.rows.get("b1")!.instructions).toContain(ROLE_PACKS["Accounts User"]!.countries.ZA);
    expect(JSON.parse(f.locales.get("b1")!)).toMatchObject({ country: "ZA", timeZone: "Africa/Johannesburg" });
    expect((await ensureRoleTraining(f.query, "s", { call: async () => za })).trained).toEqual([]);
  });
  it("leaves onboarding, lesson and board Sticks alone", async () => {
    const f = db([
      { id: "a", spawnKey: "sticks-onboarding:x", description: "Onboarding" },
      { id: "b", spawnKey: "sticks-board:s1:chair", description: "Advisory board" },
    ]);
    expect(await ensureRoleTraining(f.query, "s", { earlier: true, call: async () => za })).toEqual({ trained: [], waiting: [] });
  });
  it("counts earlier Sticks but changes none until the switch is on", async () => {
    const f = db([{ id: "old", description: "Cashier", earlier: true }]);
    expect(await ensureRoleTraining(f.query, "s", { call: async () => za })).toEqual({ trained: [], waiting: ["old"] });
    expect(f.rows.get("old")!.instructions).toBe("Hello.");
    expect(f.locales.size).toBe(0);
    expect((await ensureRoleTraining(f.query, "s", { earlier: true, call: async () => za })).trained).toEqual(["old"]);
    expect([trainEarlierOn({}), trainEarlierOn({ STICKS_TRAIN_EARLIER_STICKS: "1" })]).toEqual([false, true]);
  });
  it("looks at one Stick alone when its job just changed", async () => {
    const f = db([{ id: "b1", description: "Cashier" }]);
    const asked: unknown[][] = [];
    await ensureRoleTraining(async (sql, p = []) => (sql.includes("CROSS JOIN") && asked.push([sql.includes("b.id = $2"), ...p]), f.query(sql, p)), "s", { only: "b1", call: async () => za });
    await ensureRoleTraining(async (sql, p = []) => (sql.includes("CROSS JOIN") && asked.push([sql.includes("b.id = $2"), ...p]), f.query(sql, p)), "s", { call: async () => za });
    expect(asked).toEqual([[true, ROLE_START, "b1"], [false, ROLE_START]]);
  });
  it("asks each business only about its own Sticks, and one that does not answer waits without holding up the rest", async () => {
    const f = db([{ id: "a", description: "Cashier" }, { id: "b", org: "o2", description: "Cashier" }], ["o1", "o2"]);
    const asked: unknown[] = [];
    const logged: string[] = [];
    const call = async (target: unknown, body: Record<string, unknown>) => {
      asked.push([(target as { site: string }).site, body.sticks]);
      if ((target as { site: string }).site.startsWith("o1")) return { ok: false, reason: "not_found" };
      return za;
    };
    expect((await ensureRoleTraining(f.query, "s", { call, log: (m) => logged.push(m) })).trained).toEqual(["b"]);
    expect(asked).toEqual([["o1.usesticks.com", ["a"]], ["o2.usesticks.com", ["b"]]]);
    expect(f.rows.get("a")!.instructions).toBe("Hello.");
    expect(logged).toHaveLength(1);
  });
  it("trains a Stick whose business has no Pulsar, with no country's law assumed", async () => {
    const f = db([{ id: "a", description: "Cashier" }], []);
    expect((await ensureRoleTraining(f.query, "s", { call: async () => { throw new Error("nobody to ask"); } })).trained).toEqual(["a"]);
    expect(f.rows.get("a")!.instructions).toMatch(/Do not assume any country's law/);
  });
  it("follows a promotion: a new title brings the new training", async () => {
    const f = db([{ id: "a", description: "Bookkeeper" }]);
    await ensureRoleTraining(f.query, "s", { call: async () => za });
    f.rows.get("a")!.description = "Stock Manager";
    await ensureRoleTraining(f.query, "s", { call: async () => za });
    expect(f.rows.get("a")!.instructions).toContain(ROLE_PACKS["Stock Manager"]!.base);
    expect(f.rows.get("a")!.instructions).not.toContain(ROLE_PACKS["Accounts User"]!.base);
  });
});
