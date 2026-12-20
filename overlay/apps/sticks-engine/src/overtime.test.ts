import { describe, expect, it } from "vitest";
import { defaultCompanyHours, DutyStore } from "./duty.js";
import { ASK_FOR_OVERTIME, DEFAULT_OVERTIME_MINUTES, endedWithin, formatMinutes, overtimeAfterRun, overtimeChoice, OvertimeStore, REASON_ASKED, REASON_CLOSING } from "./overtime.js";

// Ray 2026-12-20: Sticks given working hours refused jobs after them; "Can't we give them overtime?". He said yes to:
// a person's job after hours is approved overtime, work running at closing is finished up to a limit (2 hours), past
// the limit the Stick asks and waits, and overtime is written down per Stick.
const week = defaultCompanyHours("Africa/Johannesburg");
const at = (local: string) => new Date(`${local}+02:00`);

describe("overtime rules", () => {
  it("knows when the working day ended within the limit", () => {
    expect(endedWithin(week, at("2026-11-23T17:00"), 120)).toBe(true); // Monday, just closed
    expect(endedWithin(week, at("2026-11-23T18:59"), 120)).toBe(true);
    expect(endedWithin(week, at("2026-11-23T19:01"), 120)).toBe(false);
    expect(endedWithin(week, at("2026-11-23T10:00"), 120)).toBe(false); // still working
    expect(endedWithin(week, at("2026-11-23T07:30"), 120)).toBe(false); // before the day starts
    expect(endedWithin(week, at("2026-11-28T10:00"), 120)).toBe(false); // Saturday
    expect(endedWithin(week, at("2026-11-23T17:20"), 0)).toBe(false); // the business allows no overtime
  });

  it("works on at closing or for a person's job, asks once past the limit, then rests", () => {
    expect(overtimeChoice({ closingWithin: true, personAskedWithin: false, openStretch: false, asked: false })).toEqual({ choice: "work", reason: REASON_CLOSING });
    expect(overtimeChoice({ closingWithin: false, personAskedWithin: true, openStretch: true, asked: true })).toEqual({ choice: "work", reason: REASON_ASKED });
    expect(overtimeChoice({ closingWithin: false, personAskedWithin: false, openStretch: true, asked: false })).toEqual({ choice: "ask" });
    expect(overtimeChoice({ closingWithin: false, personAskedWithin: false, openStretch: true, asked: true })).toEqual({ choice: "rest" });
    expect(overtimeChoice({ closingWithin: false, personAskedWithin: false, openStretch: false, asked: false })).toEqual({ choice: "rest" });
  });

  it("the ask names the limit and has the Stick wait for a yes", () => {
    expect(formatMinutes(120)).toBe("2 hours");
    expect(formatMinutes(90)).toBe("1 hour 30 minutes");
    expect(DEFAULT_OVERTIME_MINUTES).toBe(120);
    const ask = ASK_FOR_OVERTIME(120);
    expect(ask).toContain("2 hours");
    expect(ask).toContain("wait for their answer");
  });
});

/** The tables overtime reads, in memory: one Stick with the company's default week and its chat's runs. */
function fakeDb(opts: { overtime?: number | null; askedAt?: Date[] } = {}) {
  const stretches: Array<{ id: string; bot_id: string; thread_id: string; reason: string; started_at: Date; last_at: Date; asked_at: Date | null }> = [];
  const asks = opts.askedAt ?? [];
  const query = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
    if (sql.startsWith("CREATE") || sql.startsWith("ALTER")) return [];
    if (sql.includes("LEFT JOIN sticks_duty"))
      return [{ hours: null, off_until: null, off_reason: null, always_on: false, spawn_key: "b1", description: "Bookkeeper", hub_team: false, company_hours: week }];
    if (sql.includes("c.overtime_minutes AS m")) return [{ m: opts.overtime ?? null }];
    if (sql.startsWith("SELECT 1 FROM runs")) return asks.some((d) => d >= (p[1] as Date)) ? [{}] : [];
    if (sql.startsWith("SELECT id, asked_at FROM sticks_overtime")) {
      const s = stretches.filter((r) => r.bot_id === p[0] && r.thread_id === p[1] && r.last_at >= (p[2] as Date)).at(-1);
      return s ? [s] : [];
    }
    if (sql.startsWith("INSERT INTO sticks_overtime")) {
      stretches.push({ id: String(p[0]), bot_id: String(p[1]), thread_id: String(p[2]), reason: String(p[3]), started_at: p[4] as Date, last_at: p[4] as Date, asked_at: null });
      return [];
    }
    if (sql.startsWith("UPDATE sticks_overtime SET last_at = $2, asked_at = NULL")) {
      const s = stretches.find((r) => r.id === p[0])!;
      Object.assign(s, { last_at: p[1], asked_at: null });
      return [];
    }
    if (sql.startsWith("UPDATE sticks_overtime SET asked_at")) {
      Object.assign(stretches.find((r) => r.id === p[0])!, { asked_at: p[1], last_at: p[1] });
      return [];
    }
    return [];
  };
  return { query, stretches, duty: new DutyStore(query), store: new OvertimeStore(query) };
}

describe("overtime after a run, outside working hours", () => {
  const e = { botId: "b1", threadId: "t1" };

  it("finishes work running at closing time, writes it down, then asks once past the limit and rests", async () => {
    const db = fakeDb();
    expect((await overtimeAfterRun(db.duty, db.store, e, at("2026-11-23T17:10"))).choice).toBe("work");
    expect((await overtimeAfterRun(db.duty, db.store, e, at("2026-11-23T18:40"))).choice).toBe("work");
    expect(db.stretches).toHaveLength(1);
    expect(db.stretches[0]).toMatchObject({ reason: REASON_CLOSING, started_at: at("2026-11-23T17:10"), last_at: at("2026-11-23T18:40") });
    expect(await overtimeAfterRun(db.duty, db.store, e, at("2026-11-23T19:05"))).toEqual({ choice: "ask", limit: 120 });
    expect(db.stretches[0]!.asked_at).not.toBeNull();
    expect((await overtimeAfterRun(db.duty, db.store, e, at("2026-11-23T19:30"))).choice).toBe("rest");
  });

  it("does a job a person gives at night, and their yes after the ask carries it on", async () => {
    const db = fakeDb({ askedAt: [at("2026-11-23T21:00")] });
    expect((await overtimeAfterRun(db.duty, db.store, e, at("2026-11-23T21:30"))).choice).toBe("work");
    expect(db.stretches[0]!.reason).toBe(REASON_ASKED);
    expect((await overtimeAfterRun(db.duty, db.store, e, at("2026-11-23T23:10"))).choice).toBe("ask");
    db.stretches[0]!.last_at = at("2026-11-23T23:10");
    // The owner says keep going: a new ask in the chat.
    const yes = fakeDb({ askedAt: [at("2026-11-23T23:20")] });
    yes.stretches.push({ ...db.stretches[0]! });
    expect((await overtimeAfterRun(yes.duty, yes.store, e, at("2026-11-23T23:40"))).choice).toBe("work");
    expect(yes.stretches[0]!.asked_at).toBeNull();
  });

  it("a scheduled wake-up in the night with no one asking just rests", async () => {
    const db = fakeDb();
    expect((await overtimeAfterRun(db.duty, db.store, e, at("2026-11-24T02:00"))).choice).toBe("rest");
    expect(db.stretches).toHaveLength(0);
  });

  it("follows the business's own limit", async () => {
    const db = fakeDb({ overtime: 30 });
    expect((await overtimeAfterRun(db.duty, db.store, e, at("2026-11-23T17:20"))).choice).toBe("work");
    expect(await overtimeAfterRun(db.duty, db.store, e, at("2026-11-23T17:45"))).toEqual({ choice: "ask", limit: 30 });
  });
});
