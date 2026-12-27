import { describe, expect, it } from "vitest";
import { type DayChat, daySummaryOn, KEEP, type NightDeps, nightOf, NightSummaries, stampIn, summariseThrough, type ThreadCursor, TRIES_A_NIGHT } from "./end-of-day.js";

const JHB = "Africa/Johannesburg";
const LAGOS = "Africa/Lagos";

describe("the night of a business's own clock", () => {
  it("starts at its midnight, not at that of UTC, and ends before the morning brief", () => {
    expect(nightOf(JHB, new Date("2026-12-26T21:59:00Z"))).toBeUndefined();
    expect(nightOf(JHB, new Date("2026-12-26T22:00:00Z"))?.toISOString()).toBe("2026-12-26T22:00:00.000Z");
    expect(nightOf(LAGOS, new Date("2026-12-26T22:30:00Z"))).toBeUndefined();
    expect(nightOf(LAGOS, new Date("2026-12-26T23:00:00Z"))?.toISOString()).toBe("2026-12-26T23:00:00.000Z");
    expect(nightOf(JHB, new Date("2026-12-27T03:59:00Z"))).toBeDefined();
    expect(nightOf(JHB, new Date("2026-12-27T04:00:00Z"))).toBeUndefined();
  });

  it("says when a message was sent on that clock, so that 'tomorrow' can be worked out", () => {
    const at = new Date("2026-12-26T22:05:00Z");
    expect(stampIn(JHB)(at)).toMatch(/^Sun,? 27 Dec 2026,? 00:05$/);
    expect(stampIn(LAGOS)(at)).toMatch(/^Sat,? 26 Dec 2026,? 23:05$/);
  });

  it("is on by itself, and off with one setting", () => {
    expect([{}, { STICKS_DAY_SUMMARY: "" }, { STICKS_DAY_SUMMARY: "on" }].map(daySummaryOn)).toEqual([true, true, true]);
    expect(daySummaryOn({ STICKS_DAY_SUMMARY: " Off " })).toBe(false);
  });

  it("the summary keeps what is open, promised, dated and decided", () => {
    for (const word of ["not finished", "promised", "by when", "waits for an answer", "deadlines", "decided", "write the date", "exactly"]) expect(KEEP).toContain(word);
  });
});

describe("a chat's summary up to a message", () => {
  function chat(start: ThreadCursor, step = 50) {
    const thread = { ...start };
    let calls = 0;
    return {
      thread,
      calls: () => calls,
      compact: async (_id: string, through?: number) => {
        calls++;
        const from = thread.historyCompactedUpToSeq ?? -1;
        const to = Math.min(through ?? thread.nextMessageSeq - 1, from + step);
        if (to > from) Object.assign(thread, { historyCompactedUpToSeq: to, historyCompactionSummary: `through ${to}` });
      },
      read: async () => ({ ...thread }),
    };
  }
  const fresh = (n: number): ThreadCursor => ({ nextMessageSeq: n, historyCompactedUpToSeq: null, historyCompactionSummary: null });

  it("goes on until that message is in it and leaves the later ones", async () => {
    const c = chat(fresh(130));
    expect(await summariseThrough(c.compact, c.read, "t", 119)).toEqual({ summary: "through 119", whole: true });
    expect([c.thread.historyCompactedUpToSeq, c.calls()]).toEqual([119, 3]);
  });

  it("takes them all when no message is named, and asks nothing when there is nothing new", async () => {
    const c = chat(fresh(10));
    expect(await summariseThrough(c.compact, c.read, "t")).toEqual({ summary: "through 9", whole: true });
    expect(await summariseThrough(c.compact, c.read, "t")).toEqual({ summary: "through 9", whole: true });
    expect(c.calls()).toBe(1);
  });

  it("a round without progress stops it, and so does a chat without end", async () => {
    const stuck = chat(fresh(10), 0);
    expect((await summariseThrough(stuck.compact, stuck.read, "t", 5)).whole).toBe(false);
    expect(stuck.calls()).toBe(1);
    const long = chat(fresh(10_000), 1);
    expect((await summariseThrough(long.compact, long.read, "t", undefined, 5)).whole).toBe(false);
    expect(long.calls()).toBe(5);
  });
});

describe("the looks of a night", () => {
  const NIGHT = new Date("2026-12-26T22:30:00Z");
  type Fake = DayChat & { through?: number | null; talking?: boolean; busy?: boolean };
  const one = (id: string, more: Partial<Fake> = {}): Fake => ({ id, bot: `stick ${id}`, org: "acme", private: false, through: 7, ...more });

  function night(chats: Fake[], more: Partial<NightDeps> = {}) {
    const done: string[] = [];
    const kept: string[] = [];
    const nights = new NightSummaries({
      query: async (sql, v = []) => {
        if (sql.includes("ORDER BY t.id LIMIT 500")) return chats.filter((c) => c.id > String(v[0]) && !done.includes(c.id)).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, 500);
        const c = chats.find((x) => x.id === v[0])!;
        return [{ through: c.through, talking: c.talking ?? false, busy: c.busy ?? false }];
      },
      clock: async () => JHB,
      summarise: async (id) => {
        done.push(id);
        return { summary: `summary of ${id}`, whole: true };
      },
      remember: async ({ chatId, day, facts }) => void kept.push(`${chatId} ${day} ${facts}`),
      ...more,
    });
    return { nights, done, kept };
  }

  it("takes every chat, also past the first 500", async () => {
    const f = night(Array.from({ length: 1_203 }, (_, i) => one(`c${String(i).padStart(5, "0")}`)));
    expect(await f.nights.look(NIGHT)).toEqual({ summarised: 1_203, held: 0, failed: [] });
    expect(new Set(f.done).size).toBe(1_203);
  });

  it("goes by each business's own clock", async () => {
    const f = night([one("a"), one("b", { org: "globex" })], { clock: async (stick) => (stick === "stick b" ? LAGOS : JHB) });
    await f.nights.look(NIGHT);
    expect(f.done).toEqual(["a"]);
    await f.nights.look(new Date(NIGHT.getTime() + 60 * 60_000));
    expect(f.done).toEqual(["a", "b"]);
    await f.nights.look(new Date("2026-12-27T09:00:00Z"));
    expect(f.done).toHaveLength(2);
  });

  it("leaves a chat that is in use for the next look, and one with nothing from before today", async () => {
    const chats = [one("busy", { busy: true }), one("talking", { talking: true }), one("today", { through: null }), one("free")];
    const f = night(chats);
    expect(await f.nights.look(NIGHT)).toEqual({ summarised: 1, held: 2, failed: [] });
    chats[0]!.busy = false;
    await f.nights.look(NIGHT);
    expect(f.done).toEqual(["free", "busy"]);
  });

  it("writes the copy for the day that ended, and none of a member's private chat", async () => {
    const f = night([one("a"), one("mine", { private: true })]);
    await f.nights.look(NIGHT);
    expect(f.kept).toEqual(["a 2026-12-26 summary of a"]);
  });

  it("a chat that fails doesn't stop the others and is tried three times a night, then again the next", async () => {
    let asked = 0;
    const f = night([one("bad"), one("good")]);
    const summarise = async (id: string) => {
      if (id !== "bad") return { summary: "s", whole: true };
      asked += 1;
      if (asked === 2) return { summary: "", whole: false };
      throw new Error("gateway 402");
    };
    const nights = new NightSummaries({ ...(f.nights as unknown as { d: NightDeps }).d, summarise });
    const first = await nights.look(NIGHT);
    expect(first).toEqual({ summarised: 1, held: 0, failed: [{ chatId: "bad", step: "summarise", message: "gateway 402" }] });
    for (let i = 0; i < 5; i++) await nights.look(NIGHT);
    expect(asked).toBe(TRIES_A_NIGHT);
    await nights.look(new Date(NIGHT.getTime() + 24 * 60 * 60_000));
    expect(asked).toBe(TRIES_A_NIGHT + 1);
  });

  it("a copy that can't be written leaves the summary as it is", async () => {
    const f = night([one("a")], { remember: async () => Promise.reject(new Error("Pulsar is down")) });
    expect(await f.nights.look(NIGHT)).toEqual({ summarised: 1, held: 0, failed: [{ chatId: "a", step: "remember", message: "Pulsar is down" }] });
  });

  it("stops between two chats when the engine is about to be updated, and one look never runs beside another", async () => {
    let stop = false;
    const f = night(Array.from({ length: 20 }, (_, i) => one(`c${i}`)), { stop: () => stop });
    const [a, b] = await Promise.all([f.nights.look(NIGHT), f.nights.look(NIGHT)]);
    expect([a.summarised, b.summarised]).toEqual([20, 0]);
    stop = true;
    f.done.length = 0;
    expect((await f.nights.look(NIGHT)).summarised).toBe(0);
  });
});
