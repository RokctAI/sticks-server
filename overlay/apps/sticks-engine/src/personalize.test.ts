import { describe, expect, it } from "vitest";
import { fakeGivenRoutines } from "./given-routines-fake.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { ensurePersonalizeOffer, ONCE_CRON, PERSONALIZE_GUIDE, PERSONALIZE_NAME, withGuide } from "./personalize.js";

/** A fake SQL with the first Sticks and the routines table, answering only what personalize.ts sends. */
function fakeDb(sticks: Array<{ id: string; instructions: string | null }>, routines: Array<{ id: string; botId: string; name: string }> = []) {
  const updates: unknown[][] = [];
  const inserted: unknown[][] = [];
  const given = fakeGivenRoutines();
  const query = async (text: string, values: unknown[] = []) => {
    const known = given(text, values);
    if (known) return known;
    if (text.includes("FROM bots")) {
      expect(values).toEqual([LEAD_SPAWN_KEY]);
      return sticks.map((s) => ({ ...s, spaceId: "s1", userId: "u1" }));
    }
    if (text.startsWith("UPDATE bots")) {
      updates.push(values);
      return [];
    }
    if (text.includes("FROM routines")) return routines.filter((r) => r.botId === values[0] && r.name === values[1]);
    if (text.includes("INSERT INTO routines")) {
      inserted.push(values);
      return [{ id: values[0] }];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return { query, updates, inserted };
}

describe("personalise the first Stick (Ray 2026-12-09)", () => {
  it("adds the guide once, keeping the instructions already there", () => {
    const once = withGuide("You are the chief of staff.");
    expect(once.startsWith("You are the chief of staff.")).toBe(true);
    expect(once.endsWith(PERSONALIZE_GUIDE)).toBe(true);
    expect(withGuide(once)).toBe(once);
    expect(withGuide(null)).toBe(PERSONALIZE_GUIDE);
  });

  it("the guide offers both ways, applies with update_bot, and never says bot", () => {
    expect(PERSONALIZE_GUIDE).toContain("by hand in your Settings");
    expect(PERSONALIZE_GUIDE).toContain("update_bot");
    expect(PERSONALIZE_GUIDE.toLowerCase()).not.toMatch(/\bbot\b|rokct/);
  });

  it("queues one invite per first Stick and wakes it", async () => {
    const db = fakeDb([{ id: "cos", instructions: "Be helpful." }]);
    const woken: string[] = [];
    const now = new Date("2026-12-09T10:00:00Z");
    expect(await ensurePersonalizeOffer(db.query, "Africa/Johannesburg", async (id) => woken.push(id), now)).toBe(1);
    expect(db.updates[0]?.[1]).toBe(withGuide("Be helpful."));
    const row = db.inserted[0]!;
    expect(row[4]).toBe(PERSONALIZE_NAME);
    expect(row[6]).toEqual([ONCE_CRON]);
    expect((row[8] as Date).getTime()).toBeGreaterThan(now.getTime());
    expect(woken).toEqual([row[0]]);
  });

  it("never offers twice, and leaves guided instructions alone", async () => {
    const db = fakeDb([{ id: "lead", instructions: withGuide("Lead.") }], [{ id: "r1", botId: "lead", name: PERSONALIZE_NAME }]);
    expect(await ensurePersonalizeOffer(db.query, "UTC", async () => undefined)).toBe(0);
    expect(db.updates).toEqual([]);
    expect(db.inserted).toEqual([]);
  });
});
