import { describe, expect, it } from "vitest";
import { boardCallRule } from "./boards.js";
import { fakeGivenRoutines } from "./given-routines-fake.js";
import { BRIEF_CRON, BRIEF_NAME, briefPrompt, ensureMorningBrief, tenantTimezone } from "./lead-stick.js";

/** A fake SQL: the bots and routines tables as arrays, answering only the queries lead-stick.ts sends. */
function fakeDb(
  bots: Array<{ id: string; spaceId: string; userId: string; createdAt: string; archivedAt?: string }>,
  routines: Array<{ id: string; botId: string; name: string }> = [],
  hub?: string,
) {
  const inserted: unknown[][] = [];
  const updated: unknown[][] = [];
  const given = fakeGivenRoutines();
  const query = async (text: string, values: unknown[] = []) => {
    const known = given(text, values);
    if (known) return known;
    if (text.startsWith("CREATE TABLE IF NOT EXISTS sticks_hub_team_space")) return [];
    if (text.includes("FROM sticks_hub_team_space")) return hub ? [{ space_id: hub }] : [];
    if (text.includes("FROM bots")) {
      const first = new Map<string, (typeof bots)[number]>();
      for (const b of bots.filter((b) => !b.archivedAt).sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
        if (!first.has(b.spaceId)) first.set(b.spaceId, b);
      }
      return [...first.values()].map(({ id, spaceId, userId }) => ({ id, spaceId, userId }));
    }
    if (text.includes("FROM routines")) return routines.filter((r) => r.botId === values[0] && r.name === values[1]);
    if (text.includes("INSERT INTO routines")) {
      inserted.push(values);
      return [{ id: values[0] }];
    }
    if (text.includes("UPDATE routines SET prompt")) {
      updated.push(values);
      return [];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return { query, inserted, updated };
}

const team = [
  { id: "tumi", spaceId: "s1", userId: "u1", createdAt: "2026-11-02" },
  { id: "kabelo", spaceId: "s1", userId: "u1", createdAt: "2026-11-01" },
];

describe("lead Stick morning brief (owner's ruling 27 Nov: the top Stick is proactive)", () => {
  it("the Stick created first gets a weekday 07:30 brief, and its first wake is queued", async () => {
    const db = fakeDb(team);
    const woken: Array<[string, Date]> = [];
    const now = new Date("2026-11-27T04:00:00Z"); // Friday 06:00 in Johannesburg
    expect(await ensureMorningBrief(db.query, "Africa/Johannesburg", async (id, at) => woken.push([id, at]), now)).toBe(1);
    const row = db.inserted[0]!;
    expect(row[2]).toBe("kabelo");
    expect(row[4]).toBe(BRIEF_NAME);
    expect(row[6]).toEqual([BRIEF_CRON]);
    expect((row[8] as Date).toISOString()).toBe("2026-11-27T05:30:00.000Z");
    expect(woken).toEqual([[row[0], row[8]]]);
  });

  it("is added once: a Stick that has it, active or paused by the owner, is left alone", async () => {
    const db = fakeDb(team, [{ id: "r1", botId: "kabelo", name: BRIEF_NAME }]);
    expect(await ensureMorningBrief(db.query, "UTC", async () => {})).toBe(0);
    expect(db.inserted).toEqual([]);
    // An unedited owner brief gets the current wording (no tender reporting; the platform finds tenders).
    expect(db.updated).toEqual([["r1", briefPrompt("owner")]]);
    expect(briefPrompt("owner")).not.toContain("tender");
    expect(briefPrompt("owner")).toContain("Skip a plugin that is not connected");
  });

  it("each tenant's space gets its own lead and brief, and nothing of another's", async () => {
    const db = fakeDb([...team, { id: "lerato", spaceId: "s2", userId: "u2", createdAt: "2026-11-10" }, { id: "sipho", spaceId: "s2", userId: "u2", createdAt: "2026-11-11" }]);
    expect(await ensureMorningBrief(db.query, "UTC", async () => {})).toBe(2);
    expect(db.inserted.map((r) => [r[1], r[2], r[3]]).sort()).toEqual([["s1", "kabelo", "u1"], ["s2", "lerato", "u2"]]);
  });

  it("the senior chief of staff's brief says nothing of boards, a business's chief of staff's does (Ray 2026-12-26)", async () => {
    const both = [{ id: "senior", spaceId: "hub", userId: "u1", createdAt: "2026-11-01" }, ...team];
    const db = fakeDb(both, [], "hub");
    await ensureMorningBrief(db.query, "UTC", async () => {});
    const briefs = Object.fromEntries(db.inserted.map((r) => [r[2], String(r[5])]));
    expect(briefs.kabelo).toContain(boardCallRule());
    expect(briefs.senior).toBe(briefPrompt("owner").replace(` ${boardCallRule()}`, ""));
    expect(briefs.senior).not.toMatch(/board of directors|advisory|board meeting/i);
    // A brief it already has gets the same words.
    const had = fakeDb(both, [{ id: "r1", botId: "senior", name: BRIEF_NAME }, { id: "r2", botId: "kabelo", name: BRIEF_NAME }], "hub");
    await ensureMorningBrief(had.query, "UTC", async () => {});
    expect(Object.fromEntries(had.updated)).toEqual({ r1: briefs.senior, r2: briefs.kabelo });
  });

  it("an archived first Stick hands the lead to the next one", async () => {
    const db = fakeDb([{ ...team[1]!, archivedAt: "2026-11-20" }, team[0]!]);
    await ensureMorningBrief(db.query, "UTC", async () => {});
    expect(db.inserted[0]![2]).toBe("tumi");
  });

  it("no Sticks yet: nothing is added", async () => {
    const db = fakeDb([]);
    expect(await ensureMorningBrief(db.query, "UTC", async () => {})).toBe(0);
  });

  it("the zone comes from STICKS_TIMEZONE, else the whole-hour offset", () => {
    expect(tenantTimezone({ STICKS_TIMEZONE: "Africa/Johannesburg" }, 0)).toBe("Africa/Johannesburg");
    expect(tenantTimezone({}, 120)).toBe("Etc/GMT-2");
    expect(tenantTimezone({}, -300)).toBe("Etc/GMT+5");
    expect(tenantTimezone({}, 330)).toBe("UTC");
    expect(tenantTimezone({}, 0)).toBe("UTC");
  });
});

describe("brief carries business performance (Ray 2026-12-09)", () => {
  it("every owner brief asks for revenue from Pulsar, never worked out", async () => {
    const db = fakeDb(team);
    await ensureMorningBrief(db.query, "UTC", async () => {});
    const prompt = db.inserted[0]![5] as string;
    expect(prompt).toBe(briefPrompt("owner"));
    expect(prompt).toContain("How the business is doing");
    expect(prompt).toContain("revenue");
    expect(prompt).toContain("never worked out yourself");
  });

  it("shows revenue per person and the Sticks' share of finished work (Ray 2026-12-12)", () => {
    for (const a of ["owner", "shareholders"] as const) {
      const prompt = briefPrompt(a);
      expect(prompt).toContain("revenue per person");
      expect(prompt).toContain("use the calculator");
      expect(prompt).toContain("share of finished work");
    }
  });

  it("a Stick running as operator briefs the shareholders on performance", async () => {
    const db = fakeDb(team);
    await ensureMorningBrief(db.query, "UTC", async () => {}, new Date(), "shareholders");
    const prompt = db.inserted[0]![5] as string;
    expect(prompt).toMatch(/^Morning brief for the shareholders/);
    expect(prompt).toContain("How the business is doing");
    expect(prompt).not.toContain("for the owner");
  });
});
