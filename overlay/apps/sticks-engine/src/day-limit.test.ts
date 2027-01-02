import { describe, expect, it } from "vitest";
import { MessageBlock } from "../../../packages/contracts/src/threads/message-blocks.ts";
import { CHECK_MS, DayLimit, dayIn, LIMIT_NOTE, limitBlocks, limitWords, REMIND_MS, saysGoOn, workTitle, type DayLimitDeps } from "./day-limit.js";

const CHAT = { botId: "b1", threadId: "t1", spaceId: "sp1", userId: "u1" };
const HOUR = 3_600_000;

type Row = Record<string, unknown>;

/** The tables behind the limit, in memory: calls with their own time and price, and the stops. */
function world() {
  const calls: Array<{ bot: string; at: Date; usd: number }> = [];
  const wrote: Array<{ text: string; at: Date }> = [];
  const stops: Row[] = [];
  const posted: Array<{ bot: string; question: string }> = [];
  const closed: Array<{ messageId: string; answer: string }> = [];
  const started: Array<{ threadId: string; prompt: string }> = [];
  const runs: Record<string, { bot: string; trigger: string }> = {};
  const w = { now: new Date("2026-12-23T10:00:00Z"), tz: "Africa/Johannesburg" as string | null, mayStart: true, mayPost: true, typed: undefined as Date | "never" | undefined };
  const same = (r: Row, bot: unknown, since: unknown) => r.bot_id === bot && (r.since as Date).getTime() === new Date(String(since)).getTime();
  const deps: DayLimitDeps = {
    limitUsd: 5,
    maxRounds: () => 20,
    env: {},
    query: async (sql, p = []) => {
      if (sql.includes("AS company")) return [{ company: w.tz, own: null }];
      if (sql.includes("FROM sticks_locale")) return [];
      if (sql.includes("FROM usage_records")) return [{ usd: calls.filter((c) => c.bot === p[0] && c.at >= new Date(String(p[1]))).reduce((a, c) => a + c.usd, 0) }];
      if (sql.startsWith("SELECT \"botId\" AS bot")) return runs[String(p[0])] ? [runs[String(p[0])]] : [];
      if (sql.includes("WHERE bot_id = $1 AND (created_at")) {
        const from = new Date(String(p[1]));
        return stops.filter((s) => s.bot_id === p[0] && ((s.created_at as Date) >= from || (s.went_on_at as Date | null ?? new Date(0)) >= from)).sort((a, b) => +(b.created_at as Date) - +(a.created_at as Date)).map((s) => ({ ...s }));
      }
      if (sql.startsWith("INSERT INTO sticks_day_stops")) {
        if (stops.some((s) => same(s, p[0], p[1]))) return [];
        stops.push({ bot_id: p[0], since: new Date(String(p[1])), thread_id: p[2], space_id: p[3], user_id: p[4], title: p[5], run_id: null, message_id: null, answer: null, went_on_at: null, created_at: w.now });
        return [{ thread_id: p[2] }];
      }
      if (sql.includes("SET answer = 'Not answered'")) {
        const old = stops.filter((s) => s.bot_id === p[0] && !same(s, p[0], p[1]) && s.answer === null);
        for (const s of old) s.answer = "Not answered";
        return old.map((s) => ({ ...s }));
      }
      if (sql.startsWith("DELETE FROM sticks_day_stops")) { stops.splice(stops.findIndex((s) => same(s, p[0], p[1])), 1); return []; }
      if (sql.includes("SET run_id = $3")) { Object.assign(stops.find((s) => same(s, p[0], p[1]))!, { run_id: p[2], message_id: p[3] }); return []; }
      if (sql.startsWith("SELECT * FROM sticks_day_stops WHERE run_id")) return stops.filter((s) => s.run_id === p[0] && s.message_id === p[1]).map((s) => ({ ...s }));
      if (sql.includes("SET answer = NULL")) { Object.assign(stops.find((s) => s.run_id === p[0])!, { answer: null, went_on_at: null }); return []; }
      if (sql.includes("SET answer = $3")) {
        const s = stops.find((x) => same(x, p[0], p[1]) && x.went_on_at === null);
        if (!s) return [];
        Object.assign(s, { answer: p[2], went_on_at: p[3] ? new Date(String(p[3])) : null });
        return [1];
      }
      throw new Error(`unexpected query ${sql}`);
    },
    typedCounts: async () => w.typed,
    wrote: async (_c, after) => wrote.filter((m) => m.at > after).sort((a, b) => +b.at - +a.at),
    postAsk: async (chat, words) => {
      if (!w.mayPost) throw new Error("no database");
      posted.push({ bot: chat.botId, question: words.ask });
      return { runId: `r${posted.length}`, messageId: `m${posted.length}` };
    },
    closeAsk: async (a) => void closed.push({ messageId: a.messageId, answer: a.answer }),
    start: async (chat, prompt) => {
      if (!w.mayStart) throw new Error("not now");
      started.push({ threadId: chat.threadId, prompt });
    },
  };
  const limit = new DayLimit(deps);
  const spend = (usd: number, at: Date = w.now, bot = "b1") => void calls.push({ bot, at, usd });
  const stop = async (chat = CHAT, title = "Send the quotes", rounds?: number) => limit.stopped(chat, await limit.standing(chat.botId, w.now), title, rounds);
  const later = (ms: number) => (w.now = new Date(w.now.getTime() + ms));
  const press = (answer: string, n = 1, by = "u1", spaceId = "sp1") => limit.answer({ spaceId, runId: `r${n}`, messageId: `m${n}`, answeredByUserId: by, answer }, w.now);
  return { w, limit, spend, stop, later, press, wrote, stops, posted, closed, started, runs };
}

describe("the business's own day", () => {
  it("begins at midnight on its clock, not at midnight UTC", () => {
    expect(dayIn("Africa/Johannesburg", new Date("2026-12-23T21:59:00Z"))).toEqual({ today: "2026-12-23", start: new Date("2026-12-22T22:00:00Z") });
    expect(dayIn("Africa/Johannesburg", new Date("2026-12-23T22:00:00Z"))).toEqual({ today: "2026-12-24", start: new Date("2026-12-23T22:00:00Z") });
    expect(dayIn("America/New_York", new Date("2026-12-23T03:00:00Z")).today).toBe("2026-12-22");
  });

  it("holds on the days the clocks change", () => {
    expect(dayIn("Europe/London", new Date("2026-03-29T12:00:00Z")).start.toISOString()).toBe("2026-03-29T00:00:00.000Z");
    expect(dayIn("Europe/London", new Date("2026-03-30T12:00:00Z")).start.toISOString()).toBe("2026-03-29T23:00:00.000Z");
  });

  it("a job that crosses midnight: each day counts only its own calls", async () => {
    const f = world();
    f.w.now = new Date("2026-12-23T21:50:00Z");
    f.spend(4.5);
    expect((await f.limit.standing("b1", f.w.now)).spent).toBeCloseTo(4.5);
    f.later(20 * 60_000);
    f.spend(1);
    const s = await f.limit.standing("b1", f.w.now);
    expect(s.today).toBe("2026-12-24");
    expect(s.spent).toBeCloseTo(1);
  });

  it("without hours or a zone from Pulsar it goes by South Africa's clock; a zone nobody knows is passed over", async () => {
    const f = world();
    f.w.tz = null;
    expect((await f.limit.standing("b1", f.w.now)).since.toISOString()).toBe("2026-12-22T22:00:00.000Z");
    f.w.tz = "Mars/Olympus";
    expect((await f.limit.standing("b1", f.w.now)).since.toISOString()).toBe("2026-12-22T22:00:00.000Z");
  });
});

describe("the question the owner reads", () => {
  it("says what was used on the card, and what is left and what a yes may use under it", () => {
    expect(limitWords(5.1, 5, "Send the quotes.")).toEqual({
      ask: "I've used about 510 credits today. Should I go on?",
      more: "I've stopped for now. Still to do: Send the quotes. If you say yes, I can use about 500 more.",
    });
    expect(limitWords(5, 5, "").more).toBe("I've stopped for now. If you say yes, I can use about 500 more.");
    expect(limitWords(5.2, 5, "", true).ask).toBe("I've used about 520 more credits. Should I go on?");
  });

  it("after 20 rounds it says so, with what they used and when it asks again (queue item 793)", () => {
    expect(limitWords(0.42, 5, "Send the quotes", false, { had: 20, max: 20 })).toEqual({
      ask: "I've carried on by myself 20 times today. Should I go on?",
      more: "I've stopped for now, after about 40 credits. Still to do: Send the quotes. If you say yes, I ask again after 20 more times or about 500 credits.",
    });
    expect(limitWords(0.02, 5, "", true, { had: 20, max: 20 })).toEqual({
      ask: "I've carried on by myself 20 more times. Should I go on?",
      more: "I've stopped for now, after fewer than 10 credits. If you say yes, I ask again after 20 more times or about 500 credits.",
    });
    expect(limitWords(0.2, 5, "", false, { had: 1, max: 1 }).ask).toContain("1 time today");
  });

  it("the question fits whole on the card, also with big figures", () => {
    for (const again of [false, true]) {
      expect(limitWords(99.99, 5, "x", again).ask.length).toBeLessThanOrEqual(60);
      expect(limitWords(1, 5, "x", again, { had: 1000, max: 1000 }).ask.length).toBeLessThanOrEqual(60);
    }
  });

  it("names a goal in the owner's words and cuts a long title", () => {
    expect(workTitle("Goal: Invoice every open job (when it is done, mark it done with the goal plugin)")).toBe("Invoice every open job");
    expect(workTitle("x".repeat(200))).toHaveLength(80);
  });

  it("is a card the engine's message schema takes, with two buttons", () => {
    const blocks = limitBlocks(limitWords(5, 5, "Work"));
    for (const b of blocks) expect(() => MessageBlock.parse(b)).not.toThrow();
    // Go on comes first: the phone's widget sends the first button as its yes.
    expect(blocks[0]!.actions!.map((a) => a.id)).toEqual(["go_on", "stop"]);
  });

  it("a plain yes is a yes; anything else is not", () => {
    for (const yes of ["go on", "Go on!", "Yes", "ok", "yes please, carry on", "Ja, gaan aan", "👍", "continue with it"]) expect([yes, saysGoOn(yes)]).toEqual([yes, true]);
    for (const no of ["", "no", "yes but not now", "ok, stop", "ok later", "go on tomorrow", "gaan nie aan nie", "What is my balance?", "yesterday's invoice", "goods arrived", `yes ${"x".repeat(80)}`]) expect([no, saysGoOn(no)]).toEqual([no, false]);
  });
});

describe("stopping and going on", () => {
  it("asks once for a stretch, also when two runs of the Stick end together", async () => {
    const f = world();
    f.spend(5.1);
    expect(await Promise.all([f.stop(), f.stop()])).toEqual([true, false]);
    expect(await f.stop()).toBe(false);
    expect(f.posted).toHaveLength(1);
  });

  it("the two limits never ask twice for the same stretch, whichever comes first (queue item 793)", async () => {
    const f = world();
    f.spend(0.4);
    expect(await f.stop(CHAT, "Send the quotes", 20)).toBe(true);
    f.spend(6);
    expect(await f.stop()).toBe(false);
    await f.press("stop");
    expect(await f.stop()).toBe(false);
    expect(await f.stop(CHAT, "Send the quotes", 20)).toBe(false);
    expect(f.posted).toHaveLength(1);
    // A yes starts both counts again, so either may ask once more, and then only one does.
    f.later(HOUR);
    f.wrote.push({ text: "go on", at: f.w.now });
    f.later(HOUR);
    f.spend(5.1);
    expect(await f.stop()).toBe(true);
    expect(await f.stop(CHAT, "Send the quotes", 20)).toBe(false);
    expect(f.posted).toHaveLength(2);
  });

  it("several Sticks at once: each has its own limit and its own question", async () => {
    const f = world();
    f.spend(5.1, f.w.now, "b1");
    f.spend(4, f.w.now, "b2");
    expect((await f.limit.standing("b1", f.w.now)).spent).toBeCloseTo(5.1);
    expect((await f.limit.standing("b2", f.w.now)).spent).toBeCloseTo(4);
    f.spend(2, f.w.now, "b2");
    await Promise.all([f.stop(), f.stop({ ...CHAT, botId: "b2", threadId: "t2" })]);
    expect(f.posted.map((p) => p.bot).sort()).toEqual(["b1", "b2"]);
    f.later(1000);
    await f.press("go_on", f.posted.findIndex((p) => p.bot === "b1") + 1);
    expect((await f.limit.standing("b1", f.w.now)).spent).toBe(0);
    expect((await f.limit.standing("b2", f.w.now)).spent).toBeCloseTo(6);
  });

  it("Go on starts it again where it stopped, with the same amount from that moment, and it can stop once more", async () => {
    const f = world();
    f.spend(5.1);
    await f.stop();
    f.later(HOUR);
    expect(await f.press("go_on")).toBe(true);
    expect(f.closed).toEqual([{ messageId: "m1", answer: "Go on" }]);
    expect(f.started).toEqual([{ threadId: "t1", prompt: "Your owner said you may go on. Carry on with your open work from where you stopped, next: Send the quotes." }]);
    expect(await f.press("go_on")).toBe(true);
    expect(f.started).toHaveLength(1);
    f.later(60_000);
    f.spend(5.3);
    const s = await f.limit.standing("b1", f.w.now);
    expect(s.spent).toBeCloseTo(5.3);
    expect(s.wentOnAt).toBeDefined();
    expect([await f.stop(), await f.stop()]).toEqual([true, false]);
    expect(f.posted[1]!.question).toContain("530 more credits");
    // Not answered: the whole stretch since the first go-on still counts, so it stays stopped.
    f.later(HOUR);
    expect((await f.limit.standing("b1", f.w.now)).spent).toBeCloseTo(5.3);
  });

  it("Stop for now starts nothing and it stays stopped, until the owner writes go on", async () => {
    const f = world();
    f.spend(5.1);
    await f.stop();
    await f.press("stop");
    expect(f.started).toHaveLength(0);
    expect(f.closed).toEqual([{ messageId: "m1", answer: "Stop for now" }]);
    f.later(HOUR);
    f.wrote.push({ text: "What did we sell today?", at: f.w.now });
    expect((await f.limit.standing("b1", f.w.now)).spent).toBeCloseTo(5.1);
    f.later(HOUR);
    f.wrote.push({ text: "Go on", at: f.w.now });
    f.spend(0.4, new Date(f.w.now.getTime() + 1000));
    f.later(HOUR);
    const s = await f.limit.standing("b1", f.w.now);
    expect(s.spent).toBeCloseTo(0.4);
    expect(f.posted).toHaveLength(1);
  });

  it("a look-up counts a typed go on and writes nothing (credits-look.ts)", async () => {
    const f = world();
    f.spend(5);
    await f.stop();
    f.later(HOUR);
    f.wrote.push({ text: "go on", at: f.w.now });
    f.later(1000);
    expect(await f.limit.standing("b1", f.w.now, true)).toMatchObject({ spent: 0 });
    expect(f.stops[0]).toMatchObject({ answer: null, went_on_at: null });
    expect(await f.limit.standing("b1", f.w.now)).toMatchObject({ spent: 0 });
    expect(f.stops[0]).toMatchObject({ answer: "Go on" });
  });

  it("a typed go on counts only from when its person's words do (held-sign-ins.ts)", async () => {
    const f = world();
    f.spend(5.1);
    await f.stop();
    f.later(HOUR);
    f.wrote.push({ text: "go on", at: f.w.now });
    f.later(1000);
    f.w.typed = "never";
    expect((await f.limit.standing("b1", f.w.now)).spent).toBeCloseTo(5.1);
    f.w.typed = f.w.now; // it counts again from now on, and nothing that was typed before
    expect((await f.limit.standing("b1", f.w.now)).spent).toBeCloseTo(5.1);
    f.later(1000);
    f.wrote.push({ text: "go on", at: f.w.now });
    expect((await f.limit.standing("b1", f.w.now)).spent).toBe(0);
  });

  it("a no typed after a yes wins", async () => {
    const f = world();
    f.spend(5.1);
    await f.stop();
    f.wrote.push({ text: "go on", at: new Date(f.w.now.getTime() + 1000) }, { text: "no wait", at: new Date(f.w.now.getTime() + 2000) });
    f.later(HOUR);
    expect((await f.limit.standing("b1", f.w.now)).spent).toBeCloseTo(5.1);
  });

  it("the next day starts at nothing, and a card nobody answered is closed when a new one comes", async () => {
    const f = world();
    f.spend(5.1);
    await f.stop();
    f.later(24 * HOUR);
    expect((await f.limit.standing("b1", f.w.now)).spent).toBe(0);
    f.spend(6);
    expect(await f.stop()).toBe(true);
    expect(f.closed).toEqual([{ messageId: "m1", answer: "Not answered" }]);
  });

  it("yesterday's card pressed today gives today's work a fresh amount from then", async () => {
    const f = world();
    f.spend(5.1);
    await f.stop();
    f.later(24 * HOUR);
    f.spend(3);
    f.later(60_000);
    await f.press("go_on");
    expect(f.started).toHaveLength(1);
    f.later(60_000);
    expect((await f.limit.standing("b1", f.w.now)).spent).toBe(0);
  });

  it("only the person it asked may answer, and other cards are left alone", async () => {
    const f = world();
    f.spend(5.1);
    await f.stop();
    expect(await f.press("go_on", 1, "someone-else")).toBe(true);
    expect(await f.press("go_on", 1, "u1", "another-business")).toBe(true);
    expect(f.started).toHaveLength(0);
    expect(await f.press("go_on", 9)).toBe(false);
    // Other words typed on the card go to the Stick itself.
    expect(await f.press("What did it cost?")).toBe(false);
    expect(await f.press("yes, go on")).toBe(true);
    expect(f.started).toHaveLength(1);
  });

  it("while nothing may start, Go on fails and the card can be pressed again", async () => {
    const f = world();
    f.spend(5.1);
    await f.stop();
    f.w.mayStart = false;
    await expect(f.press("go_on")).rejects.toThrow("not now");
    expect(f.closed).toHaveLength(0);
    expect((await f.limit.standing("b1", f.w.now)).spent).toBeCloseTo(5.1);
    f.w.mayStart = true;
    await f.press("go_on");
    expect(f.started).toHaveLength(1);
  });

  it("a card that could not be posted is asked again after the next run", async () => {
    const f = world();
    f.spend(5.1);
    f.w.mayPost = false;
    expect(await f.stop()).toBe(false);
    f.w.mayPost = true;
    expect(await f.stop()).toBe(true);
  });
});

describe("one long run of its own", () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("is told to finish its step once the Stick is past the limit, and again if it goes on", async () => {
    const f = world();
    f.runs.r = { bot: "b1", trigger: "follow_up" };
    let t = f.w.now.getTime();
    expect(f.limit.steer({ runId: "r" }, t)).toBeUndefined();
    await settle();
    f.spend(5.2);
    expect(f.limit.steer({ runId: "r" }, (t += CHECK_MS - 1))).toBeUndefined();
    expect(f.limit.steer({ runId: "r" }, (t += 1))).toBeUndefined();
    await settle();
    expect(f.limit.steer({ runId: "r" }, (t += 1))).toBe(LIMIT_NOTE);
    expect(f.limit.steer({ runId: "r" }, (t += 1))).toBeUndefined();
    expect(f.limit.steer({ runId: "r" }, (t += REMIND_MS))).toBe(LIMIT_NOTE);
  });

  it("a run a person asked for is never told to stop", async () => {
    const f = world();
    f.runs.r = { bot: "b1", trigger: "user" };
    f.spend(50);
    let t = f.w.now.getTime();
    for (let i = 0; i < 5; i++) {
      expect(f.limit.steer({ runId: "r" }, (t += CHECK_MS))).toBeUndefined();
      await settle();
    }
  });
});
