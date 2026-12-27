import { describe, expect, it } from "vitest";
import { fakeGivenRoutines } from "./given-routines-fake.js";
import { ensureWeeklyReview, REVIEW_CRON, REVIEW_NAME, REVIEW_PROMPT } from "./weekly-review.js";

function fakeDb(routines: Array<{ id: string; botId: string; name: string }> = []) {
  const inserted: unknown[][] = [];
  const given = fakeGivenRoutines();
  const query = async (text: string, values: unknown[] = []) => {
    const known = given(text, values);
    if (known) return known;
    if (text.includes("FROM bots")) return [{ id: "kabelo", spaceId: "s1", userId: "u1" }];
    if (text.includes("UPDATE routines")) return [];
    if (text.includes("FROM routines")) return routines.filter((r) => r.botId === values[0] && r.name === values[1]);
    if (text.includes("INSERT INTO routines")) {
      inserted.push(values);
      return [{ id: values[0] }];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return { query, inserted };
}

describe("weekly review (Ray 2026-12-11)", () => {
  it("gives the lead Stick a Monday 07:00 review, once, and queues its first run", async () => {
    const db = fakeDb();
    const woken: unknown[] = [];
    const now = new Date("2026-12-11T08:00:00Z"); // a Friday
    expect(await ensureWeeklyReview(db.query, "Africa/Johannesburg", async (id, at) => woken.push([id, at]), now)).toBe(1);
    const row = db.inserted[0]!;
    expect(row[2]).toBe("kabelo");
    expect(row[4]).toBe(REVIEW_NAME);
    expect(row[6]).toEqual([REVIEW_CRON]);
    expect((row[8] as Date).toISOString()).toBe("2026-12-14T05:00:00.000Z");
    expect(woken).toEqual([[row[0], row[8]]]);
  });

  it("leaves a Stick that has it, active or paused, alone", async () => {
    const db = fakeDb([{ id: "r1", botId: "kabelo", name: REVIEW_NAME }]);
    expect(await ensureWeeklyReview(db.query, "UTC", async () => {})).toBe(0);
  });

  it("brings a review still on the old Pulsar-only wording up to date, and only that one", async () => {
    const db = fakeDb([{ id: "r1", botId: "kabelo", name: REVIEW_NAME }]);
    const updates: unknown[][] = [];
    const query = async (text: string, values: unknown[] = []) => {
      if (text.startsWith("UPDATE routines")) updates.push([text, ...values]);
      return db.query(text, values);
    };
    expect(await ensureWeeklyReview(query, "UTC", async () => {})).toBe(0);
    expect(updates).toHaveLength(1);
    const [text, id, prompt, oldPrompt] = updates[0] as [string, string, string, string];
    // The match is on the whole old text, so a review the owner edited is never overwritten.
    expect(text).toContain("prompt = $3");
    expect(id).toBe("r1");
    expect(prompt).toBe(REVIEW_PROMPT);
    expect(oldPrompt.startsWith("Weekly review. You lead the team")).toBe(true);
    expect(oldPrompt).not.toContain("Pulsar is not connected");
    expect(oldPrompt).not.toBe(REVIEW_PROMPT);
  });

  it("skips the Pulsar steps without comment when Pulsar is not connected, and chases from the board", () => {
    expect(REVIEW_PROMPT).toContain("If Pulsar is not connected, leave them out without comment");
    expect(REVIEW_PROMPT).toContain("whose board work is late or stuck");
    expect(REVIEW_PROMPT).not.toContain("tender");
  });

  it("keeps numbers from Pulsar, asks before writing, and caps the owner's decisions at three", () => {
    expect(REVIEW_PROMPT).toContain("from Pulsar only");
    expect(REVIEW_PROMPT).toContain("week_of");
    expect(REVIEW_PROMPT).toContain("at most three decisions");
    expect(REVIEW_PROMPT).toContain("asks the owner first");
  });
});
