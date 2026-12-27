import { describe, expect, it } from "vitest";
import {
  applyDutyChange,
  defaultCompanyHours,
  DutyError,
  dutyPluginDocument,
  dutyState,
  DutyStore,
  fillDefaultCompanyHours,
  followsCompany,
  parseHours,
  resolveHours,
  UNTIL_TOLD,
  withinHours,
} from "./duty.js";

const WEEKDAYS = { tz: "Africa/Johannesburg", days: { mon: [["08:00", "17:00"]], tue: [["08:00", "17:00"]] } };

type Bot = { spawn_key: string | null; description: string | null; org: string; hub_team?: boolean };

/** The duty, company hours and bots tables in memory, answering the store's queries. */
function memoryDb(bots: Record<string, Bot> = { b1: { spawn_key: "b1", description: "Bookkeeper", org: "o1" } }) {
  const duty = new Map<string, { hours: unknown; off_until: Date | null; off_reason: string | null; always_on: boolean }>();
  const company = new Map<string, { hours: unknown; source: string }>();
  const locale = new Map<string, unknown>();
  const blank = () => ({ hours: null as unknown, off_until: null as Date | null, off_reason: null as string | null, always_on: false });
  const query = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
    const id = p[0] as string;
    if (sql.startsWith("CREATE TABLE") || sql.startsWith("ALTER TABLE")) return [];
    if (sql.includes("FROM bots b") && sql.includes("LEFT JOIN sticks_duty")) {
      const bot = bots[id];
      if (!bot) return [];
      const d = duty.get(id) ?? blank();
      return [{ ...d, spawn_key: bot.spawn_key, description: bot.description, hub_team: bot.hub_team === true, company_hours: company.get(bot.org)?.hours ?? null }];
    }
    if (sql.includes('s."organizationId" AS org FROM bots b')) return bots[id] ? [{ org: bots[id].org }] : [];
    if (sql.includes("FROM sticks_locale")) return locale.has(id) ? [{ body: locale.get(id) }] : [];
    if (sql.includes("SELECT hours, source FROM sticks_company_hours")) return company.has(id) ? [company.get(id)!] : [];
    if (sql.startsWith("DELETE FROM sticks_company_hours")) return company.delete(id), [];
    if (sql.includes("INSERT INTO sticks_company_hours")) {
      if (sql.includes("DO NOTHING")) {
        if (company.has(id)) return [];
        company.set(id, { hours: JSON.parse(p[1] as string), source: "default" });
        return [{ org_id: id }];
      }
      company.set(id, { hours: JSON.parse(p[1] as string), source: p[2] as string });
      return [];
    }
    const row = duty.get(id) ?? blank();
    if (sql.includes("(bot_id, hours, always_on) VALUES ($1, NULL, true)")) duty.set(id, { ...row, hours: null, always_on: true });
    else if (sql.includes("(bot_id, hours, always_on)")) duty.set(id, { ...row, hours: p[1] === null ? null : JSON.parse(p[1] as string), always_on: false });
    if (sql.includes("(bot_id, off_until")) duty.set(id, { ...row, off_until: p[1] as Date | null, off_reason: p[2] as string | null });
    return [];
  };
  return { query, duty, company, locale, store: new DutyStore(query) };
}
const memoryStore = () => memoryDb().store;

describe("the tables of the working hours (agent queue item 1116)", () => {
  it("are made once when two ask at the same moment, as Postgres fails one of two that make the same table", async () => {
    const making = new Set<string>();
    const query = async (sql: string) => {
      if (making.has(sql)) throw new Error("duplicate key value violates unique constraint pg_type_typname_nsp_index");
      making.add(sql);
      await new Promise((resolve) => setTimeout(resolve, 1));
      making.delete(sql);
      return [];
    };
    await Promise.all([new DutyStore(query as never).ensure(), new DutyStore(query as never).ensure()]);
    expect(making.size).toBe(0);
  });

  it("are made once more when somebody else was making the same table at that moment", async () => {
    const lost = Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("duplicate key value violates unique constraint \"pg_type_typname_nsp_index\""), { code: "23505" }) });
    const asked: string[] = [];
    const query = async (sql: string) => {
      asked.push(sql);
      if (asked.length === 1) throw lost;
      return [];
    };
    await new DutyStore(query as never).ensure();
    expect(asked[1]).toBe(asked[0]);
    const broken = async () => Promise.reject(new Error("the database is away"));
    await expect(new DutyStore(broken as never).ensure()).rejects.toThrow("the database is away");
  });
});

describe("working hours", () => {
  const hours = parseHours(WEEKDAYS);
  it("Monday 09:00 Johannesburg (07:00 UTC) is working; 18:00 and Sunday are resting", () => {
    expect(withinHours(hours, new Date("2026-11-23T07:00:00Z"))).toBe(true);
    expect(withinHours(hours, new Date("2026-11-23T16:00:00Z"))).toBe(false);
    expect(withinHours(hours, new Date("2026-11-22T09:00:00Z"))).toBe(false);
  });
  it("refuses bad time zones, days and ranges", () => {
    expect(() => parseHours({ tz: "Mars/Base", days: {} })).toThrow(DutyError);
    expect(() => parseHours({ tz: "UTC", days: { funday: [] } })).toThrow(DutyError);
    expect(() => parseHours({ tz: "UTC", days: { mon: [["17:00", "08:00"]] } })).toThrow(DutyError);
  });
  it("no hours set means always working", () => {
    expect(dutyState({ hours: null, offUntil: null, offReason: null, source: "none" }, new Date()).on_duty).toBe(true);
  });
});

describe("off duty when told", () => {
  const now = new Date("2026-11-23T07:00:00Z");
  it("off until told: stays off with no end, back on when told", async () => {
    const store = memoryStore();
    const off = await applyDutyChange(store, "b1", { off: { reason: "owner said stop" } }, now);
    expect(off).toEqual({ on_duty: false, state: "off_duty", reason: "owner said stop", until: null });
    expect((await store.get("b1")).offUntil?.getTime()).toBe(UNTIL_TOLD.getTime());
    expect((await applyDutyChange(store, "b1", { on: true }, now)).on_duty).toBe(true);
  });
  it("off until a time: back on by itself after it", async () => {
    const store = memoryStore();
    await applyDutyChange(store, "b1", { off: { until: "2026-11-23T08:00:00Z" } }, now);
    const d = await store.get("b1");
    expect(dutyState(d, now).state).toBe("off_duty");
    expect(dutyState(d, new Date("2026-11-23T08:00:01Z")).on_duty).toBe(true);
  });
  it("off duty wins over working hours; a past time is refused", async () => {
    const store = memoryStore();
    await applyDutyChange(store, "b1", { hours: WEEKDAYS, off: {} }, now);
    expect(dutyState(await store.get("b1"), now).state).toBe("off_duty");
    await expect(applyDutyChange(store, "b1", { off: { until: "2020-01-01T00:00:00Z" } }, now)).rejects.toThrow(DutyError);
  });
  it("outside hours reads as resting", async () => {
    const store = memoryStore();
    expect((await applyDutyChange(store, "b1", { hours: WEEKDAYS }, new Date("2026-11-22T09:00:00Z"))).state).toBe("resting");
  });
});

// Ray 2026-12-20: "Other sticks have to get working hours from company working hours"; the hub team and the senior chief
// of staff stay always on; "some sticks come set like in cortex but in normal tenants it's fine".
describe("company working hours", () => {
  const MON_10 = new Date("2026-11-23T08:00:00Z"); // Monday 10:00 Johannesburg
  const MON_19 = new Date("2026-11-23T17:00:00Z"); // Monday 19:00 Johannesburg
  const SAT_10 = new Date("2026-11-28T08:00:00Z");
  const week = defaultCompanyHours("Africa/Johannesburg");

  it("the default week is Monday to Friday, 08:00 to 17:00, in the business's time zone", () => {
    expect(week.tz).toBe("Africa/Johannesburg");
    expect(Object.keys(week.days)).toEqual(["mon", "tue", "wed", "thu", "fri"]);
    expect(week.days.fri).toEqual([["08:00", "17:00"]]);
    expect(withinHours(week, MON_10)).toBe(true);
    expect(withinHours(week, MON_19)).toBe(false);
    expect(withinHours(week, SAT_10)).toBe(false);
  });

  it("an ordinary Stick follows them; the chief of staff, the platform's own Sticks and the hub team do not", () => {
    expect(followsCompany({ spawnKey: "c9b1", description: "Bookkeeper", inHubTeam: false })).toBe(true);
    expect(followsCompany({ spawnKey: null, description: "HR", inHubTeam: false })).toBe(true);
    expect(followsCompany({ spawnKey: "chief-of-staff:b1", description: "Chief of staff", inHubTeam: false })).toBe(false);
    expect(followsCompany({ spawnKey: "x", description: "Chief of Staff (Sales hat)", inHubTeam: false })).toBe(false);
    for (const key of ["sticks-hub-senior-chief-of-staff", "sticks-hub-lead", "sticks-market-watch:s1", "sticks-owner-pa:s1", "sticks-board:advisory:s1", "sticks-onboarding", "lesson-host:r1"])
      expect(followsCompany({ spawnKey: key, description: "Anything", inHubTeam: false })).toBe(false);
    expect(followsCompany({ spawnKey: "dev-1", description: "Developer", inHubTeam: true })).toBe(false);
  });

  it("own hours win, then always on, then the company's; nothing set stays always on", () => {
    const own = parseHours(WEEKDAYS);
    expect(resolveHours({ hours: own, alwaysOn: false }, true, week)).toEqual({ hours: own, source: "own" });
    expect(resolveHours({ hours: null, alwaysOn: true }, true, week)).toEqual({ hours: null, source: "always" });
    expect(resolveHours({ hours: null, alwaysOn: false }, true, week)).toEqual({ hours: week, source: "company" });
    expect(resolveHours({ hours: null, alwaysOn: false }, false, week)).toEqual({ hours: null, source: "none" });
    expect(resolveHours({ hours: null, alwaysOn: false }, true, null)).toEqual({ hours: null, source: "none" });
  });

  it("a business with no company hours is unchanged: its Sticks stay on duty", async () => {
    const { store } = memoryDb();
    const d = await store.get("b1");
    expect(d.source).toBe("none");
    expect(dutyState(d, MON_19).on_duty).toBe(true);
  });

  it("once the business has hours, its ordinary Sticks rest outside them; the chief of staff and hub team stay on", async () => {
    const db = memoryDb({
      b1: { spawn_key: "b1", description: "Bookkeeper", org: "o1" },
      cos: { spawn_key: "chief-of-staff:cos", description: "Chief of staff", org: "o1" },
      senior: { spawn_key: "sticks-hub-senior-chief-of-staff", description: "Senior chief of staff", org: "hub" },
      dev: { spawn_key: "dev", description: "Developer", org: "hub", hub_team: true },
    });
    await db.store.setCompanyHours("o1", week);
    await db.store.setCompanyHours("hub", week);
    const b1 = await db.store.get("b1");
    expect(b1.source).toBe("company");
    expect(dutyState(b1, MON_10).state).toBe("working");
    expect(dutyState(b1, MON_19)).toEqual({ on_duty: false, state: "resting", reason: "outside working hours", until: null });
    for (const id of ["cos", "senior", "dev"]) expect(dutyState(await db.store.get(id), MON_19).on_duty).toBe(true);
  });

  it("a Stick that came set up keeps its own setting; company hours never write over it", async () => {
    const db = memoryDb({ preset: { spawn_key: "preset", description: "Reliability engineer", org: "o1" }, nightly: { spawn_key: "n", description: "Night shift", org: "o1" } });
    await applyDutyChange(db.store, "preset", { always_on: true }, MON_10);
    await applyDutyChange(db.store, "nightly", { hours: { tz: "Africa/Johannesburg", days: { mon: [["18:00", "24:00"]] } } }, MON_10);
    await db.store.setCompanyHours("o1", week);
    expect((await db.store.get("preset")).source).toBe("always");
    expect(dutyState(await db.store.get("preset"), MON_19).on_duty).toBe(true);
    const nightly = await db.store.get("nightly");
    expect(nightly.source).toBe("own");
    expect(dutyState(nightly, MON_19).on_duty).toBe(true);
    expect(dutyState(nightly, MON_10).on_duty).toBe(false);
    expect(db.duty.get("preset")).toMatchObject({ always_on: true, hours: null });
  });

  it("hours:null drops a Stick's own hours, so it follows the company's again", async () => {
    const db = memoryDb();
    await db.store.setCompanyHours("o1", week);
    await applyDutyChange(db.store, "b1", { always_on: true }, MON_10);
    expect((await db.store.get("b1")).source).toBe("always");
    await applyDutyChange(db.store, "b1", { hours: null }, MON_10);
    expect((await db.store.get("b1")).source).toBe("company");
  });

  it("the default is filled in once at onboarding, in the business's time zone, never over the owner's hours", async () => {
    const db = memoryDb({ cos: { spawn_key: "chief-of-staff:cos", description: "Chief of staff", org: "o1" }, cos2: { spawn_key: "chief-of-staff:cos2", description: "Chief of staff", org: "o2" } });
    db.locale.set("cos", { timeZone: "Europe/London" });
    expect(await fillDefaultCompanyHours(db.query, "cos", {})).toEqual(defaultCompanyHours("Europe/London"));
    expect(db.company.get("o1")).toMatchObject({ source: "default" });
    await db.store.setCompanyHours("o1", parseHours(WEEKDAYS));
    expect(await fillDefaultCompanyHours(db.query, "cos", {})).toBeUndefined();
    expect((await db.store.companyHours("o1"))).toEqual({ hours: parseHours(WEEKDAYS), source: "owner" });
    // No time zone from Pulsar: the engine's, else South Africa's.
    expect((await fillDefaultCompanyHours(db.query, "cos2", {}))?.tz).toBe("Africa/Johannesburg");
    expect(await fillDefaultCompanyHours(db.query, "unknown", {})).toBeUndefined();
  });

  it("the duty plugin tells the Stick about company hours and always on", () => {
    const doc = JSON.stringify(dutyPluginDocument("https://engine.example"));
    expect(doc).toContain("company_hours");
    expect(doc).toContain("always_on");
  });
});
