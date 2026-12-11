import { describe, expect, it } from "vitest";
import {
  MARKET_CHECK_ASK, MARKET_WATCH_CRON, MARKET_WATCH_INSTRUCTIONS, MARKET_WATCH_ROUTINE,
  ensureMarketWatchRoutine, ensureMarketWatchStick, marketTriggerLine, marketWatchSpawnKey,
} from "./market-watch.js";
import { saveOperator, shareholderBriefPrompt } from "./operator.js";

function fakeDb(opts: { existing?: string; sticks?: Array<{ id: string; spaceId: string; userId: string }>; routine?: boolean } = {}) {
  const calls: Array<[string, unknown[]]> = [];
  const query = async (text: string, values: unknown[] = []) => {
    calls.push([text, values]);
    if (text.includes(`WHERE "spawnKey" = $1`)) {
      const key = String(values[0]);
      return opts.existing && key.startsWith("sticks-market-watch:") ? [{ id: opts.existing, spaceId: "s1", userId: "u1" }] : [];
    }
    if (text.includes(`"spawnKey" LIKE`)) return opts.sticks ?? [];
    if (text.startsWith(`SELECT id FROM routines`)) return opts.routine ? [{ id: "r" }] : [];
    if (text.startsWith(`SELECT "userId" FROM bots`)) return [{ userId: "u1" }];
    return [];
  };
  return { query, calls };
}

describe("market-watch Stick in Operator mode (Ray 2026-12-11)", () => {
  it("makes one market-watch Stick owned by the owner", async () => {
    const db = fakeDb();
    const id = await ensureMarketWatchStick(db.query, "s1", "u1");
    const insert = db.calls.find(([t]) => t.startsWith("INSERT INTO bots"))!;
    expect(insert[1].slice(0, 3)).toEqual([id, "s1", "u1"]);
    expect(insert[1]).toContain(marketWatchSpawnKey("s1"));
  });

  it("does not make a second one", async () => {
    const db = fakeDb({ existing: "mw1" });
    expect(await ensureMarketWatchStick(db.query, "s1", "u1")).toBe("mw1");
    expect(db.calls.some(([t]) => t.startsWith("INSERT INTO bots"))).toBe(false);
  });

  it("turning Operator on makes it without the owner setting anything", async () => {
    const db = fakeDb();
    await saveOperator(db.query, "s1", "kabelo", [{ name: "Thandi", email: "thandi@example.com" }]);
    const made = db.calls.filter(([t]) => t.startsWith("INSERT INTO bots")).map(([, v]) => v[7]);
    expect(made).toContain(marketWatchSpawnKey("s1"));
  });

  it("gets a Monday check before the review, once", async () => {
    const db = fakeDb({ sticks: [{ id: "mw1", spaceId: "s1", userId: "u1" }] });
    const woken: string[] = [];
    expect(await ensureMarketWatchRoutine(db.query, "Africa/Johannesburg", async (id) => woken.push(id))).toBe(1);
    const insert = db.calls.find(([t]) => t.startsWith("INSERT INTO routines"))!;
    expect(insert[1]).toContain(MARKET_WATCH_ROUTINE);
    expect(MARKET_WATCH_CRON).toBe("30 6 * * 1");
    expect(woken).toHaveLength(1);
    const again = fakeDb({ sticks: [{ id: "mw1", spaceId: "s1", userId: "u1" }], routine: true });
    expect(await ensureMarketWatchRoutine(again.query, "Africa/Johannesburg", async () => 0)).toBe(0);
  });

  it("the shareholder brief carries the market and the performance trigger", () => {
    const p = shareholderBriefPrompt([{ name: "Thandi", email: "thandi@example.com" }]);
    expect(p).toContain(marketTriggerLine());
    expect(p).toContain(MARKET_CHECK_ASK);
  });

  it("sets its own watch list, reports only, and follows branding", () => {
    expect(MARKET_WATCH_INSTRUCTIONS).toContain("you decide what to watch");
    expect(MARKET_WATCH_INSTRUCTIONS).toContain("never contact customers");
    expect(MARKET_WATCH_INSTRUCTIONS).not.toMatch(/ROKCT|Rakazo/);
    expect(MARKET_WATCH_INSTRUCTIONS).toContain("never a bot");
  });
});
