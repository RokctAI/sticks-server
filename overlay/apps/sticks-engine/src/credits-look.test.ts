import { describe, expect, it } from "vitest";
import { asksAboutCredits, CreditsLook, dayInWords, factsInWords, fitOf, renewalDay, stepsOf, usableCredits, whatToDo, type Look, type LookDeps, type OwnDay } from "./credits-look.js";
import { CHECK_BEFORE_DONE_NOTE, callKind } from "./checked-before-done.js";
import { uncalculatedNumbers } from "./number-guard.js";
import type { CreditsAnswer } from "./pulsar-credits.js";

const NOW = new Date("2026-12-25T10:00:00Z");
/** Credits in micro-dollars, as Pulsar sends them. */
const credits = (n: number) => n * 10_000;

const PLENTY: CreditsAnswer = { ok: true, balance_micros: credits(640), used_percent: 14, low: false, renews_at: "2027-01-08" };
const FEW: CreditsAnswer = { ok: true, balance_micros: credits(120), used_percent: 84, low: true, renews_at: "2027-01-08" };
const NONE: CreditsAnswer = { ok: true, balance_micros: 0, used_percent: 100, low: true, renews_at: "2027-01-08" };

type World = {
  answer?: CreditsAnswer | "down" | "hangs";
  hub?: boolean;
  day?: OwnDay;
  cap?: { cap: number; mine: number; all: number };
  /** What the business's calls cost lately, in dollars, and how many there were. */
  price?: { usd: number; n: number };
  bigRun?: { p90: number; n: number };
  nobody?: boolean;
};

function world(w: World = {}) {
  const asked: string[] = [];
  const wrote: string[] = [];
  const s = { now: NOW, answer: w.answer ?? PLENTY };
  const deps: LookDeps = {
    percent: 90,
    now: () => s.now,
    somebodyAsked: async () => !w.nobody,
    day: async () => w.day ?? { limitUsd: 5, spentUsd: 1.2, today: "2026-12-25", rounds: { had: 3, max: 20 } },
    transport: () => ({
      call: async (path) => {
        asked.push(path);
        if (s.answer === "down") throw new Error("no answer");
        if (s.answer === "hangs") return new Promise(() => undefined);
        return s.answer;
      },
    }),
    query: async (sql) => {
      // The engine's own tables are made and brought up to date on first use; that is no change by the look-up.
      if (!/^\s*(SELECT|CREATE|ALTER|DO|UPDATE sticks_tenants)/.test(sql)) wrote.push(sql);
      if (sql.includes("AS org FROM bots")) return [{ org: "org1" }];
      if (sql.includes("FROM sticks_tenants WHERE platform")) return w.hub ? [1] : [];
      if (sql.includes("FROM usage_records")) return [{ usd: w.price?.usd ?? null, n: w.price?.n ?? 0 }];
      if (sql.includes("percentile_cont")) return [{ p90: w.bigRun?.p90 ?? null, n: w.bigRun?.n ?? 0 }];
      if (sql.includes("FROM sticks_assignments")) return w.cap ? [{ space_id: "sp1", credit_cap: w.cap.cap }] : [];
      if (sql.includes("GREATEST")) return [{ at: null }];
      if (sql.includes("FROM sticks_credit_run_bots")) return [{ mine: w.cap!.mine, all: w.cap!.all }];
      return [];
    },
  };
  const look = new CreditsLook(deps);
  const note = (prompt: string, trigger = "user") => look.note({ runId: "r1", botId: "b1", threadId: "t1", spaceId: "sp1", trigger, prompt });
  return { look, note, asked, wrote, s };
}

const answer = async (w: World, steps?: number, somebody = true) => (await world(w).look.answer("b1", "t1", steps, somebody)) as Record<string, any>;

describe("a Stick looks up the credits", () => {
  it("with plenty left: the figures, the renewal date and its own day", async () => {
    const a = await answer({});
    expect(a).toMatchObject({ credits_left: 640, used_percent: 14, renews_on: "2027-01-08", your_day: { credits: 500, used: 120, left: 380 } });
    expect(a.facts).toContain("640 credits left (14% used). They renew on 8 January 2027, in 14 days.");
    expect(a.facts).toContain("you may use 500 credits a day, and 120 are used today; you have carried on 3 of 20 times.");
    expect(a.do).not.toContain("tell the person");
  });

  it("with few left: it says so, and what may still be used before it wraps up", async () => {
    const a = await answer({ answer: FEW });
    // 120 left at 84%: the period holds 750, and the last 10% of it is kept.
    expect(a.usable_before_you_wrap_up).toBe(45);
    expect(a.do).toContain("running low");
    expect(a.do).toContain("Do small requests as always");
  });

  it("with none left: nothing big starts", async () => {
    const a = await answer({ answer: NONE }, 10);
    expect(a).toMatchObject({ credits_left: 0, usable_before_you_wrap_up: 0, work: { steps: 10, fits: "no" } });
    expect((await answer({ answer: NONE })).do).toContain("Start nothing big");
  });

  it("a business that owes says so, never a number below zero", async () => {
    const a = await answer({ answer: { ...NONE, balance_micros: credits(-3) } });
    expect(a).toMatchObject({ credits_left: 0, credits_owed: 3 });
    expect(a.facts).toContain("No credits left: 3 more than the plan holds are used already");
  });

  it("no date while a payment is late: new credits come with it", async () => {
    const a = await answer({ answer: { ...FEW, renews_at: null as never } });
    expect(a.renews_on).toBeUndefined();
    expect(a.facts).toContain("No renewal date is known: new credits come with the next payment.");
  });

  it("the hub, and a business whose plan has no number, have no limit", async () => {
    for (const w of [{ hub: true }, { answer: { ok: false, reason: "service_unavailable" } }] satisfies World[]) {
      const a = await answer(w, 5_000);
      expect(a).toMatchObject({ credit_limit: "none", work: { fits: "yes" } });
      expect(a.credits_left).toBeUndefined();
      // Its own day still holds, so a person who asks gets that.
      expect(a.facts).toContain("This business has no limit on its credits. For work you carry on by yourself you may use 500 credits a day");
    }
    const hub = world({ hub: true });
    await hub.look.answer("b1", "t1", undefined, true);
    expect(hub.asked).toEqual([]);
  });

  it("when Pulsar does not answer it never makes a figure up", async () => {
    for (const bad of ["down", { ok: false, reason: "bad_signature" }, { ok: true }] as const) {
      const a = await answer({ answer: bad });
      expect(a.credit_limit).toBe("unknown");
      expect(a.credits_left).toBeUndefined();
      expect(a.do).toContain("Never guess a figure");
    }
  });

  it("an assigned Stick gets its share, and work is measured by it", async () => {
    // A fifth of (360 used by all + 640 left) is 200, of which it used 150.
    const a = await answer({ cap: { cap: 0.2, mine: credits(150), all: credits(360) } }, 60);
    expect(a.your_share).toEqual({ percent: 20, used: 150, left: 50 });
    expect(a.facts).toContain("Your own share is 20% of them: 50 left.");
    expect(a.work.fits).toBe("no");
  });

  it("only reads: it asks Pulsar for the balance and writes nothing", async () => {
    const f = world({ answer: FEW, cap: { cap: 0.2, mine: 0, all: 0 } });
    await f.look.answer("b1", "t1", 100, true);
    await f.note("how many credits are left?");
    expect(new Set(f.asked)).toEqual(new Set(["/credits/balance"]));
    expect(f.wrote).toEqual([]);
  });
});

describe("before big work", () => {
  it("says whether it fits, with what a step of this business costs lately", async () => {
    // Half a credit a step: 100 steps need 50 of the 565 that may be used.
    expect((await answer({ price: { usd: 0.005, n: 400 } }, 100)).work).toEqual({ steps: 100, needs_about: 50, fits: "yes" });
    // Too few calls to tell: one credit a step.
    expect((await answer({ price: { usd: 0.005, n: 5 } }, 100)).work.needs_about).toBe(100);
    const no = await answer({ answer: FEW }, 200);
    expect(no.work).toMatchObject({ needs_about: 200, fits: "no" });
    expect(no.do).toContain("needs about 200 credits and may not fit. Before you start, tell the person in one plain sentence");
    expect(no.do).toContain("With nobody there to ask, do the most important part");
    expect((await answer({ answer: FEW }, 40)).work.fits).toBe("close");
    expect((await answer({ answer: FEW }, 20)).work.fits).toBe("yes");
  });

  it("keeps two of the business's big runs back, or the last tenth, whichever is more", () => {
    expect(usableCredits({ left: 640, usedPercent: 20, percent: 90 })).toBe(560);
    expect(usableCredits({ left: 640, usedPercent: 20, bigRun: 100, percent: 90 })).toBe(440);
    expect(usableCredits({ left: 50, usedPercent: 91, percent: 90 })).toBe(0);
    expect(usableCredits({ left: 0, percent: 90 })).toBe(0);
    expect(usableCredits({ left: 100, percent: 90 })).toBe(90);
  });

  it("a business the hub lets run on credit may use all of it", async () => {
    expect((await answer({ answer: { ...FEW, run_on_credit: true } })).usable_before_you_wrap_up).toBe(120);
  });

  it("takes only a real count of steps", () => {
    expect(stepsOf("40")).toBe(40);
    expect(stepsOf("2.2")).toBe(3);
    expect(stepsOf("9999999999")).toBe(100_000);
    for (const bad of [undefined, "", "many", "0", "-4", "NaN"]) expect(stepsOf(bad)).toBeUndefined();
  });

  it("a big job's question names the credits only when it may not fit", async () => {
    expect(await world({}).look.bigJobWords("b1", "t1", 100, true)).toBe("");
    const words = await world({ answer: FEW }).look.bigJobWords("b1", "t1", 100, true);
    expect(words).toContain("may also not fit in the credits: it needs about 100. 120 credits left (84% used).");
    expect(await world({ answer: FEW }).look.bigJobWords("b1", "t1", 100, false)).toBe("");
    expect(await world({ hub: true }).look.bigJobWords("b1", "t1", 100_000, true)).toBe("");
  });
});

describe("the figures at the start of a turn, without a model turn for the look-up", () => {
  it("are there when a person asks about the credits", async () => {
    const note = await world({}).note("How many credits do we have left?");
    expect(note).toContain("640 credits left (14% used). They renew on 8 January 2027");
    expect(note).toContain("You don't need check_credits for it.");
    expect(note).not.toContain("may not fit");
  });

  it("are asked for in the ways people write it, and not by a credit note or a credit limit", () => {
    for (const yes of ["how many credits are left?", "Credits?", "Hoeveel krediete is oor?", "are we out of credit", "what is our credit balance", "Amakhredithi asele malini?"]) expect(asksAboutCredits(yes), yes).toBe(true);
    for (const no of ["Make a credit note for INV-12", "raise Thabo's credit limit to R5000", "he paid by credit card", "accredited suppliers"]) expect(asksAboutCredits(no), no).toBe(false);
  });

  it("are there for a long list that may not fit, and not for one that fits", async () => {
    expect(await world({}).note("Send a reminder to these 40 customers")).toBeUndefined();
    const note = await world({ answer: FEW }).note("Find me 300 restaurants in Polokwane");
    expect(note).toContain("If this is a job of 300 items, it may need about 300 credits.");
    // A phone number is no count, and money is none either.
    expect(await world({}).note("Call 0821234567 about the R9000 quote")).toBeUndefined();
  });

  it("are there while credits are low, with no word to say about it for a small request", async () => {
    const note = await world({ answer: FEW }).note("What is on my list today?");
    expect(note).toContain("Do small requests as always, with no word about credits.");
    expect(await world({ answer: NONE }).note("What is on my list today?")).toContain("Start nothing big");
  });

  it("are left out otherwise, and Pulsar is asked once in five minutes for all of a business's runs", async () => {
    const f = world({});
    for (let i = 0; i < 5; i++) expect(await f.note("What is on my list today?")).toBeUndefined();
    expect(f.asked).toHaveLength(1);
    f.s.answer = FEW;
    f.s.now = new Date(NOW.getTime() + 6 * 60_000);
    expect(await f.note("What is on my list today?")).toContain("running low");
  });

  it("reads only what the person wrote, not the data the engine puts under it", async () => {
    expect(await world({}).note("Morning!\n\nCurrent turn data from Sticks\nMemory: they asked how many credits are left")).toBeUndefined();
  });

  it("a slow or silent Pulsar never holds a run up", async () => {
    expect(await world({ answer: "down" }).note("What is on my list today?")).toBeUndefined();
    expect(await world({ answer: "hangs" }).note("how many credits are left?")).toBeUndefined();
    expect(await world({ answer: "down" }).note("how many credits are left?")).toContain("The credits can't be read right now.");
  });
});

describe("who gets the figures", () => {
  it("a run nobody of the business asked for gets no figure, only whether to start", async () => {
    for (const [w, steps, go] of [[PLENTY, 50, true], [FEW, 200, false], [FEW, undefined, false], [NONE, undefined, false], [PLENTY, undefined, true]] as const) {
      const a = await answer({ answer: w }, steps, false);
      expect(a.start_big_work).toBe(go);
      expect(Object.keys(a).sort()).toEqual(["do", "start_big_work"]);
      expect(String(a.do)).not.toMatch(/\d/);
      expect(a.do).toContain("Don't speak about the business's credits in this chat.");
    }
  });

  it("no note for a chat app's run, or for a run nobody asked for", async () => {
    expect(await world({}).note("how many credits are left?", "messaging")).toBeUndefined();
    expect(await world({ nobody: true }).note("how many credits are left?")).toBeUndefined();
  });
});

describe("the engine's other checks", () => {
  it("the figures a Stick passes on are looked up, not worked out, so the number guard lets them through", async () => {
    const f = world({ answer: { ...PLENTY, balance_micros: credits(643) } });
    const reply = "You have 643 credits left. They renew on 8 January 2027.";
    expect(uncalculatedNumbers(reply, [f.look.toldIn("t1")])).toEqual(["643"]);
    await f.note("how many credits are left?");
    expect(uncalculatedNumbers(reply, [f.look.toldIn("t1")])).toEqual([]);
    expect(f.look.toldIn("t2")).toBe("");
    f.s.now = new Date(NOW.getTime() + 2 * 3_600_000);
    expect(f.look.toldIn("t1")).toBe("");
  });

  it("looking the credits up does not count as checking a change it made", () => {
    expect(callKind({ name: "check_credits", args: {} })).toBe("neither");
    expect(CHECK_BEFORE_DONE_NOTE).toContain("check the result");
  });

  it("the renewal is a day, whatever Pulsar adds to it", () => {
    expect(renewalDay("2027-01-08")).toBe("2027-01-08");
    expect(renewalDay("2027-01-08 00:00:00")).toBe("2027-01-08");
    for (const bad of [null, undefined, "", "soon", "2027-13-40"]) expect(renewalDay(bad)).toBeUndefined();
    expect(dayInWords("2027-01-08")).toBe("8 January 2027");
  });

  it("says today and tomorrow", () => {
    const at = (renewsInDays: number): Look => ({ limit: "set", left: 5, owed: 0, usable: 0, low: true, nearEnd: true, perStep: 1, renewsOn: "2026-12-26", renewsInDays });
    expect(factsInWords(at(1))).toBe("5 credits left. They renew on 26 December 2026, tomorrow.");
    expect(factsInWords(at(0))).toContain(", today.");
    expect(whatToDo(at(1))).toContain("nearly used up");
    expect(fitOf(at(1), 1).fits).toBe("no");
  });
});
