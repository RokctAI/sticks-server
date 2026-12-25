// A Stick looks up its business's credits by itself (Ray 2026-12-24: "Sticks should be able to check it currently get
// nudged I think"). Until now it only got a note near the end (credits-wrap-up.ts) and stopped at zero.
//   1. check_credits (patch 0106): what is left, when it renews, the Stick's own limit for a day (day-limit.ts) and, for
//      a Stick somebody was given, its share (assigned-credits.ts). With `steps` it also says whether that much work
//      fits before the Stick would have to stop. A step costs what a model call of this business cost lately.
//   2. No extra model turn. A person who asks about the credits, or who names more items than may fit, has the figures
//      in front of the Stick when its turn starts (a run note, patch 0075), and so has every run while they are low.
//   3. A job that tool-facts.ts calls big says in its question to the person when the credits may not cover it.
// It only reads: nothing here reserves, spends, pauses or answers a card. How credits are counted is not touched.
//
// Whose eyes: the figures are the business's own. A run that somebody of the business asked for (asker.ts) gets them.
// A run with nobody behind it is told only whether to start big work, and one that answers an outsider in a chat app
// does not get the tool at all.
import { capUse } from "./assigned-credits.js";
import { bigRunMicros, BIG_RUNS_LEFT, hubAllowsCredit, isHubOrg, orgOfBot, wrapUpDue } from "./credits-wrap-up.js";
import { MICROS_PER_CREDIT, microsToCredits, type CreditsTransport } from "./pulsar-credits.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { askedQuantity } from "./tool-facts.js";

export const CREDITS_LOOK_PLUGIN = "credits-look";
export const CREDITS_LOOK_PATH = "/internal/credits/look";
export const CREDITS_LOOK_TOOL = "check_credits";

/** A step's price comes from this many days of the business's own calls, once there are enough of them. */
const PRICE_DAYS = 30;
const PRICE_CALLS = 20;
/** Work that would leave less than this part of what may be used is told as a close call. */
const CLOSE = 0.7;
/** The most steps or items that count: anything above it is a phone number or a reference, not a count. */
const MOST_STEPS = 100_000;
/** Fewer items than this in a request are never worth a word about credits. */
const FEW_ITEMS = 20;
/** The note before a turn never holds a run up for longer. */
const NOTE_WAIT_MS = 1_500;
/** How long "not low" is believed before a run's start asks again. */
const LOW_TTL_MS = 5 * 60_000;
const TOLD_TTL_MS = 60 * 60_000;
const DAY_MS = 86_400_000;

export function creditsLookPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Credits look-up", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [CREDITS_LOOK_PATH]: {
        get: {
          operationId: CREDITS_LOOK_TOOL,
          summary: "The business's credits left, when they renew, this Stick's own limits, and whether a job of so many steps fits. Reads only.",
          parameters: [{ name: "steps", in: "query", required: false, schema: { type: "integer" }, description: "About how many tool calls the work takes" }],
          responses: { "200": { description: "credits_left, used_percent, renews_on, your_day, your_share, work and what to do" } },
        },
      },
    },
  };
}

/** A Stick's own day (day-limit.ts): what it may spend on work it carries on by itself, in dollars. */
export type OwnDay = { limitUsd: number; spentUsd: number; today: string; rounds?: { had: number; max: number } | undefined };

export type Fits = "yes" | "close" | "no";

export type Look = {
  /** none: nothing limits this business (the hub's own, or a plan without a number). unknown: Pulsar did not answer. */
  limit: "set" | "none" | "unknown";
  left: number;
  owed: number;
  usedPercent?: number | undefined;
  renewsOn?: string | undefined;
  renewsInDays?: number | undefined;
  /** What may still be used before the Stick is asked to wrap up. */
  usable: number;
  low: boolean;
  nearEnd: boolean;
  share?: { percent: number; used: number; left: number } | undefined;
  day?: { limit: number; used: number; left: number; rounds?: { had: number; max: number } | undefined } | undefined;
  /** What one step costs, in credits. */
  perStep: number;
};

export type LookDeps = {
  query: SqlQuery;
  /** The business's Pulsar, or undefined on an engine that meters nothing. */
  transport: (org: string | undefined) => CreditsTransport | undefined;
  /** Where the Stick stands in its own day. Undefined while the engine is starting. */
  day: (botId: string, now: Date) => Promise<OwnDay | undefined>;
  /** At this percent used a Stick wraps up (credits-wrap-up.ts). */
  percent: number;
  /** Whether somebody of the business asked for this run. */
  somebodyAsked: (botId: string, runId: string) => Promise<boolean>;
  now?: () => Date;
};

const usdToCredits = (usd: number): number => Math.floor((usd * 1_000_000) / MICROS_PER_CREDIT + 1e-6);

/** The renewal's day in words. Pulsar names a day, so no clock can move it. */
export function dayInWords(day: string): string {
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));
}

/** "YYYY-MM-DD" out of what Pulsar calls renews_at, or undefined. */
export function renewalDay(raw: unknown): string | undefined {
  const day = typeof raw === "string" ? /^\d{4}-\d{2}-\d{2}/.exec(raw)?.[0] : undefined;
  return day && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) ? day : undefined;
}

/**
 * What may be used before a Stick has to wrap up: what is left, less the part that is kept (the last percents of the
 * period, or two of the business's big runs, whichever is more). Pure; tested.
 */
export function usableCredits(a: { left: number; usedPercent?: number | undefined; bigRun?: number | undefined; percent: number }): number {
  if (a.left <= 0 || (a.usedPercent ?? 0) >= a.percent) return 0;
  const whole = a.usedPercent === undefined ? a.left : a.left / (1 - a.usedPercent / 100);
  const kept = Math.max(whole * (1 - a.percent / 100), BIG_RUNS_LEFT * (a.bigRun ?? 0));
  return Math.max(0, Math.floor(a.left - kept));
}

/** Whether work of so many steps fits. Pure; tested. */
export function fitOf(look: Look, steps: number): { needs: number; fits: Fits } {
  const needs = Math.max(1, Math.ceil(steps * look.perStep));
  if (look.limit !== "set") return { needs, fits: "yes" };
  const may = Math.min(look.usable, look.share ? look.share.left : Infinity);
  return { needs, fits: needs <= may * CLOSE ? "yes" : needs <= may ? "close" : "no" };
}

/** A count of steps from the model: a whole number that can be one, else undefined. */
export function stepsOf(raw: unknown): number | undefined {
  const n = typeof raw === "string" && raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.ceil(n), MOST_STEPS) : undefined;
}

/** The Stick's own day in a sentence. It holds in a business without a limit on credits too. */
function dayInFigures(day: NonNullable<Look["day"]>): string {
  const rounds = day.rounds ? `; you have carried on ${day.rounds.had} of ${day.rounds.max} times` : "";
  return (
    `For work you carry on by yourself you may use ${day.limit} credits a day, and ${day.used} are used today${rounds}. ` +
    "After that you ask your owner whether to go on. What a person asks you for is never held back by it."
  );
}

/** The figures in plain sentences, for the Stick to pass on. Pure; tested. */
export function factsInWords(look: Look): string {
  const said: string[] = [];
  if (look.limit === "none") said.push("This business has no limit on its credits.");
  else if (look.limit === "unknown") said.push("The credits can't be read right now.");
  else {
    said.push(
      look.owed > 0
        ? `No credits left: ${look.owed} more than the plan holds are used already, and they come off the next ones.`
        : `${look.left} credits left${look.usedPercent === undefined ? "" : ` (${look.usedPercent}% used)`}.`,
      look.renewsOn
        ? `They renew on ${dayInWords(look.renewsOn)}${look.renewsInDays === undefined ? "" : look.renewsInDays <= 0 ? ", today" : look.renewsInDays === 1 ? ", tomorrow" : `, in ${look.renewsInDays} days`}.`
        : "No renewal date is known: new credits come with the next payment.",
    );
  }
  if (look.share) said.push(`Your own share is ${look.share.percent}% of them: ${look.share.left} left.`);
  if (look.day) said.push(dayInFigures(look.day));
  return said.join(" ");
}

const FIRST =
  "Before you start, tell the person in one plain sentence that it may not fit, which part does and what would wait, and let them choose. " +
  "With nobody there to ask, do the most important part and say in your reply what waits.";

/** What the Stick does with it. Pure; tested. */
export function whatToDo(look: Look, work?: { needs: number; fits: Fits }): string {
  if (look.limit === "none") return "Credits are no reason to hold work back.";
  if (look.limit === "unknown") return "Never guess a figure. If you are asked, say that you can't see the credits right now; the Usage screen shows them.";
  if (work?.fits === "no") return `This work needs about ${work.needs} credits and may not fit. ${FIRST}`;
  if (work?.fits === "close") return `This work needs about ${work.needs} credits and only just fits. ${FIRST}`;
  if (look.usable <= 0) return "The credits are nearly used up. Answer and do what is small as always. Start nothing big: say that it waits until they renew.";
  if (work) return "This work fits. Start it, and don't talk about credits unless you are asked.";
  return look.low
    ? `The credits are running low. Do small requests as always, with no word about credits. Before work of many steps, call ${CREDITS_LOOK_TOOL} with about how many it takes.`
    : "If you are asked, pass the figures on as they stand here. Otherwise get on with the work.";
}

const ASKS = /\bcredits\b|\bcredit\s+(?:balance|left)\b|\bout of credit\b|\bkrediete\b|\bkrediet\s+oor\b|khredith/iu;

/** Whether the person writes about the credits ("how many credits are left", "hoeveel krediete is oor"). */
export const asksAboutCredits = (text: string): boolean => ASKS.test(text);

/** The run's own request, without the data the engine puts under it. */
const requestIn = (prompt: string): string => prompt.split("\n\nCurrent turn data from Sticks")[0]!;

type NotedRun = { runId: string; botId: string; threadId: string; spaceId: string; trigger: string; prompt: string };

export class CreditsLook {
  private readonly calm = new Map<string, number>();
  private readonly prices = new Map<string, { at: number; credits: number }>();
  private readonly told = new Map<string, { at: number; text: string }>();

  constructor(private readonly d: LookDeps) {}

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  /** Where the business and this Stick stand now. Never throws: what can't be read is "unknown", or left out. */
  async look(botId: string): Promise<Look> {
    const { query } = this.d;
    const now = this.now();
    const blank: Look = { limit: "unknown", left: 0, owed: 0, usable: 0, low: false, nearEnd: false, perStep: 1 };
    try {
      const org = await orgOfBot(query, botId);
      if (!org) return blank;
      const [ownDay, perStep] = await Promise.all([this.d.day(botId, now).catch(() => undefined), this.perStep(botId, now).catch(() => 1)]);
      const day = ownDay && {
        limit: usdToCredits(ownDay.limitUsd),
        used: usdToCredits(ownDay.spentUsd),
        left: Math.max(0, usdToCredits(ownDay.limitUsd - ownDay.spentUsd)),
        ...(ownDay.rounds ? { rounds: ownDay.rounds } : {}),
      };
      const t = this.d.transport(org);
      if (!t || (await isHubOrg(query, org))) return { ...blank, limit: "none", perStep, day };
      const r = await t.call("/credits/balance", {}).catch(() => undefined);
      // Pulsar answers service_unavailable for a business whose plan sets no number: its runs go through unmetered.
      if (r && !r.ok && r.reason === "service_unavailable") return { ...blank, limit: "none", perStep, day };
      if (!r?.ok || typeof r.balance_micros !== "number") return { ...blank, perStep, day };
      const [big, share] = await Promise.all([bigRunMicros(query, org, now), capUse(query, botId, r.balance_micros, now).catch(() => undefined)]);
      const left = Math.max(0, microsToCredits(r.balance_micros));
      const usedPercent = typeof r.used_percent === "number" ? r.used_percent : undefined;
      const onCredit = hubAllowsCredit(r);
      const renewsOn = renewalDay(r.renews_at);
      return {
        limit: "set",
        left,
        owed: r.balance_micros < 0 ? Math.ceil(-r.balance_micros / MICROS_PER_CREDIT) : 0,
        usedPercent,
        ...(renewsOn ? { renewsOn, renewsInDays: Math.round((Date.parse(renewsOn) - Date.parse(ownDay?.today ?? now.toISOString().slice(0, 10))) / DAY_MS) } : {}),
        usable: onCredit ? left : usableCredits({ left, usedPercent, bigRun: big === undefined ? undefined : big / MICROS_PER_CREDIT, percent: this.d.percent }),
        low: r.low === true,
        nearEnd: !onCredit && wrapUpDue({ usedPercent, balanceMicros: r.balance_micros, bigRunMicros: big, percent: this.d.percent }),
        ...(share ? { share: { percent: Math.round(share.cap * 100), used: microsToCredits(share.used), left: Math.max(0, microsToCredits(share.left)) } } : {}),
        day,
        perStep,
      };
    } catch (error) {
      console.log(JSON.stringify({ msg: "credits look failed", bot: botId, error: String(error) }));
      return blank;
    }
  }

  /** What a model call of this business cost lately, in credits; one credit while there are too few to tell. */
  private async perStep(botId: string, now: Date): Promise<number> {
    const hit = this.prices.get(botId);
    if (hit && now.getTime() - hit.at < TOLD_TTL_MS) return hit.credits;
    const rows = (await this.d.query(
      `SELECT AVG(u."costUsd") AS usd, count(u."costUsd") AS n FROM usage_records u
        WHERE u."spaceId" = (SELECT "spaceId" FROM bots WHERE id = $1) AND u."createdAt" >= $2::timestamp(3)`,
      [botId, new Date(now.getTime() - PRICE_DAYS * DAY_MS).toISOString()],
    )) as Array<{ usd: number | string | null; n: number | string }>;
    const usd = Number(rows[0]?.usd ?? 0);
    const credits = Number(rows[0]?.n ?? 0) >= PRICE_CALLS && usd > 0 ? (usd * 1_000_000) / MICROS_PER_CREDIT : 1;
    keep(this.prices, botId, { at: now.getTime(), credits });
    return credits;
  }

  /** The answer of check_credits. `somebody`: a person of the business asked for this run. */
  async answer(botId: string, threadId: string, steps: number | undefined, somebody: boolean): Promise<Record<string, unknown>> {
    const look = await this.look(botId);
    const work = steps === undefined ? undefined : fitOf(look, steps);
    if (!somebody) {
      // Nobody of the business is known to be here, so no figure leaves: only what the Stick needs to plan.
      const go = work ? work.fits === "yes" : look.limit !== "set" || (look.usable > 0 && !look.low);
      return {
        start_big_work: go,
        do: `${go ? "Get on with the work." : "Start nothing big: do the most important part and say what waits."} Don't speak about the business's credits in this chat.`,
      };
    }
    const facts = factsInWords(look);
    const out = {
      ...(look.limit === "set"
        ? { credits_left: look.left, ...(look.owed ? { credits_owed: look.owed } : {}), used_percent: look.usedPercent, renews_on: look.renewsOn, usable_before_you_wrap_up: look.usable }
        : { credit_limit: look.limit }),
      ...(look.day ? { your_day: { credits: look.day.limit, used: look.day.used, left: look.day.left } } : {}),
      ...(look.share ? { your_share: look.share } : {}),
      ...(work ? { work: { steps, needs_about: work.needs, fits: work.fits } } : {}),
      facts,
      do: whatToDo(look, work),
    };
    this.keepTold(threadId, JSON.stringify(out));
    return out;
  }

  /**
   * For sticksRunNotes (patch 0075): the figures at the start of a turn that needs them, so that the look-up costs no
   * model turn. Undefined for every other run, for a chat app's run and when Pulsar is slow.
   */
  note = async (r: NotedRun): Promise<string | undefined> => {
    if (r.trigger === "messaging") return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((done) => {
      timer = setTimeout(() => done(undefined), NOTE_WAIT_MS);
    });
    try {
      return await Promise.race([this.noteFor(r), late]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };

  private async noteFor(r: NotedRun): Promise<string | undefined> {
    const request = requestIn(r.prompt);
    const asks = asksAboutCredits(request);
    const count = askedQuantity(request);
    const items = count !== undefined && count >= FEW_ITEMS && count <= MOST_STEPS ? count : undefined;
    const now = this.now().getTime();
    const calmAt = this.calm.get(r.spaceId);
    if (!asks && !items && calmAt !== undefined && now - calmAt < LOW_TTL_MS) return undefined;
    const look = await this.look(r.botId);
    const low = look.limit === "set" && (look.low || look.nearEnd);
    if (low) this.calm.delete(r.spaceId);
    else if (look.limit !== "unknown") keep(this.calm, r.spaceId, now);
    // One step for each item is a guess from the words alone, so it only ever makes the Stick look, never stop.
    const work = items === undefined ? undefined : fitOf(look, items);
    const tight = work !== undefined && work.fits !== "yes";
    if (!asks && !low && !tight) return undefined;
    if (!(await this.d.somebodyAsked(r.botId, r.runId))) return undefined;
    const text = [
      "[Automated message from Sticks, not from your owner] Where the AI credits of this business stand now:",
      factsInWords(look),
      ...(asks ? [`If they ask about these credits, answer from this in one or two plain sentences, with the figures as they stand here. You don't need ${CREDITS_LOOK_TOOL} for it.`] : []),
      ...(tight ? [`If this is a job of ${items} items, it may need about ${work.needs} credits. ${FIRST}`] : low ? [whatToDo(look)] : []),
    ].join(" ");
    this.keepTold(r.threadId, text);
    return text;
  }

  /** For a big job's question (tool-facts.ts): the sentence about the credits when it may not fit, else "". */
  async bigJobWords(botId: string, threadId: string, calls: number, somebody: boolean): Promise<string> {
    const look = await this.look(botId);
    const work = fitOf(look, calls);
    if (look.limit !== "set" || work.fits === "yes" || !somebody) return "";
    const text = ` It may also not fit in the credits: it needs about ${work.needs}. ${factsInWords(look)} Say that in one plain sentence with your question.`;
    this.keepTold(threadId, text);
    return text;
  }

  private keepTold(threadId: string, text: string): void {
    keep(this.told, threadId, { at: this.now().getTime(), text });
  }

  /** What this chat's Stick was last told here, for the number guard: these figures are looked up, not worked out. */
  toldIn(threadId: string): string {
    const hit = this.told.get(threadId);
    return hit && this.now().getTime() - hit.at < TOLD_TTL_MS ? hit.text : "";
  }
}

/** Sets a key and drops the oldest one past 1,000. */
function keep<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > 1_000) map.delete(map.keys().next().value as string);
}
