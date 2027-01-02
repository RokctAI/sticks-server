// The day limit of a Stick that keeps working by itself (agent queue item 754). Keep-going (keep-going.ts) had a limit
// of 5 dollars a day for each Stick, but it never counted: the figure it was given was always 0, and the limit itself
// was set to endless, because it leaned on a daily cap in Pulsar that Ray took out on 2026-12-01 ("unlimited Sticks
// share one plate"). This is not that cap come back: a person who asks a Stick for something is never refused. It only
// ends the Stick's own "keep going", so that a runaway cannot spend the AI balance every business shares.
//   1. What counts: every model call of the Stick and its helpers since midnight on the business's own clock, from the
//      engine's usage records. Each call has its own time, so a job that crosses midnight is split between the days.
//   2. At the limit the Stick stops and one card asks the owner whether to go on. No model turn, and no second card for
//      the same stretch, also when two of its runs end together.
//   3. "Go on" (the button, or those words typed in the chat) gives it the same amount again from that moment. Without a
//      yes it does only what a person asks it, until the next day.
//      The other limit, the number of pushes a day (keep-going.ts maxPerDay, 20), asks on the same card, and "Go on"
//      starts both counts again (agent queue item 793). On the cheapest model it is the one that is reached first.
//   4. One long run by itself is not cut off: it gets a note after its tools to finish its step and stop (patch 0071).
// It holds for every Stick, the hub's own and businesses on a free plan too: they have no limit on credits, but a
// runaway of theirs spends the same balance. Each Stick has its own limit; there is none for a business as a whole.
import { zonedDateTime } from "../../../packages/core/src/primitives/time.ts";
import { COMPANY_HOURS_TABLE_SQL, DUTY_TABLE_SQL } from "./duty.js";
import { DEFAULT_TIME_ZONE, LOCALE_TABLE_SQL, readLocale } from "./company-locale.js";
import { MICROS_PER_CREDIT } from "./pulsar-credits.js";
import type { SqlQuery } from "./plugin-draft-store.js";

/** One row for each time a Stick stopped at its limit. `since` is where the spending that stopped it was counted from. */
export const DAY_STOPS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_day_stops (
  bot_id text NOT NULL,
  since timestamptz NOT NULL,
  thread_id text NOT NULL,
  space_id text NOT NULL,
  user_id text NOT NULL,
  title text NOT NULL DEFAULT '',
  run_id text,
  message_id text,
  answer text,
  went_on_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bot_id, since)
)`;

/** A call whose price is not known counts as one credit, as the credits do (pulsar-credits.ts microsOf). */
const UNPRICED_USD = MICROS_PER_CREDIT / 1_000_000;
const CREDITS_PER_USD = 1_000_000 / MICROS_PER_CREDIT;
/** How often a long run's spending is looked up again, and how often it is told again to stop. */
export const CHECK_MS = 60_000;
export const REMIND_MS = 5 * 60_000;
/** Runs nobody asked for: keep-going's own, and a card or renewal that starts the Stick again. */
const SELF_STARTED = "follow_up";

export const GO_ON = { id: "go_on", label: "Go on" } as const;
export const STOP_FOR_NOW = { id: "stop", label: "Stop for now" } as const;

/** The card run's prompt. A model reads it only when the owner types an answer instead of pressing a button. */
export const LIMIT_TASK =
  "You stopped because you reached today's limit for work you do by yourself, and asked your owner whether to go on. " +
  "If they said yes, carry on with your open work from where you stopped. If they said no, leave that work for now. " +
  "If they wrote about something else, do what they ask.";

export const LIMIT_NOTE =
  "[Automated message from Sticks, not from your owner] " +
  "You have reached today's limit for work you do by yourself. Finish the step you are on, then start nothing new. " +
  "Reply now with a short note: what you finished, where you got to, and what is left. Then stop. " +
  "Do not ask whether to go on: your owner gets a card that asks it.";

export const wentOnPrompt = (title: string) =>
  `Your owner said you may go on. Carry on with your open work from where you stopped${title ? `, next: ${title}` : ""}.`;

function known(tz: string | null | undefined): tz is string {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export async function ensureDayStops(query: SqlQuery): Promise<void> {
  for (const ddl of [DAY_STOPS_TABLE_SQL, DUTY_TABLE_SQL, COMPANY_HOURS_TABLE_SQL, LOCALE_TABLE_SQL]) await query(ddl, []);
}

/** The Stick's clock: its business's working hours name the zone, else its own hours, else Pulsar's, else ours. */
export async function clockOf(query: SqlQuery, botId: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const rows = (await query(
    `SELECT c.hours->>'tz' AS company, d.hours->>'tz' AS own FROM bots b JOIN spaces s ON s.id = b."spaceId"
       LEFT JOIN sticks_company_hours c ON c.org_id = s."organizationId"
       LEFT JOIN sticks_duty d ON d.bot_id = b.id WHERE b.id = $1`,
    [botId],
  )) as Array<{ company: string | null; own: string | null }>;
  const set = [rows[0]?.company, rows[0]?.own].find(known);
  if (set) return set;
  const locale = await readLocale(query, botId).catch(() => undefined);
  return [locale?.timeZone, env.STICKS_TIMEZONE?.trim()].find(known) ?? DEFAULT_TIME_ZONE.ZA!;
}

/** The date in a zone and the moment that day began there. Pure; tested. */
export function dayIn(tz: string, now: Date): { today: string; start: Date } {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return { today, start: zonedDateTime(`${today}T00:00:00`, tz)! };
}

/** What a Stick's model calls cost since a moment, in dollars. Its helpers run under its own id, so they count too. */
export async function spentSince(query: SqlQuery, botId: string, since: Date): Promise<number> {
  const rows = (await query(
    // usage_records keeps UTC wall time without a zone (cycle-usage.ts); the space narrows it to the index.
    `SELECT COALESCE(SUM(COALESCE(u."costUsd", $3::float8)), 0) AS usd FROM usage_records u
      WHERE u."spaceId" = (SELECT "spaceId" FROM bots WHERE id = $1) AND u."botId" = $1 AND u."createdAt" >= $2::timestamp(3)`,
    [botId, since.toISOString(), UNPRICED_USD],
  )) as Array<{ usd: number | string }>;
  return Number(rows[0]?.usd ?? 0);
}

const YES =
  /^(yes|yep|yeah|yebo|ok|okay|sure|please do|do it|go|go on|go ahead|carry on|continue|keep going|proceed|ja|gaan aan|gaan voort|gaan maar aan|👍)(?![\p{L}\p{N}])/iu;
const NO = /(?<![\p{L}\p{N}])(no|not|don'?t|don’t|stop|wait|later|tomorrow|nee|nie|wag|môre)(?![\p{L}\p{N}])/iu;

/** Whether what the owner typed says to go on: a short yes with no "but not now" in it. Pure; tested. */
export function saysGoOn(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length <= 60 && YES.test(t) && !NO.test(t);
}

/** The work in plain words: a goal without the hint that keep-going gives the model. Pure; tested. */
export function workTitle(title: string): string {
  const t = title.replace(/ \(when it is done, mark it done with the goal plugin\)$/, "").replace(/^Goal: /, "").replace(/\s+/g, " ").trim();
  const cut = t.length > 80 ? `${t.slice(0, 79).trimEnd()}…` : t;
  return cut.replace(/[.\s]+$/, "");
}

/**
 * What the owner reads. `ask` stands on the card, in the phone's widget and in its notification, so it is whole by itself and
 * fits the card's two lines (60 characters at most). `more` stands under it in the chat. `again`: it stopped once more after
 * a "go on", and the figures are from then on. `rounds`: it was the number of pushes that stopped it, and how many it may
 * have. Pure; tested.
 */
export function limitWords(spentUsd: number, limitUsd: number, title: string, again = false, rounds?: { had: number; max: number }): { ask: string; more: string } {
  const credits = (usd: number) => Math.round((usd * CREDITS_PER_USD) / 10) * 10;
  const times = (n: number, more = "") => `${n} ${more}${n === 1 ? "time" : "times"}`;
  const left = workTitle(title);
  const todo = left ? [`Still to do: ${left}.`] : [];
  if (!rounds) {
    return {
      ask: `I've used about ${credits(spentUsd)} ${again ? "more credits" : "credits today"}. Should I go on?`,
      more: ["I've stopped for now.", ...todo, `If you say yes, I can use about ${credits(limitUsd)} more.`].join(" "),
    };
  }
  const used = credits(spentUsd) ? `about ${credits(spentUsd)} credits` : "fewer than 10 credits";
  return {
    ask: `I've carried on by myself ${again ? times(rounds.had, "more ") : `${times(rounds.had)} today`}. Should I go on?`,
    more: [`I've stopped for now, after ${used}.`, ...todo, `If you say yes, I ask again after ${times(rounds.max, "more ")} or about ${credits(limitUsd)} credits.`].join(" "),
  };
}
export const LIMIT_DETAIL = 'You can also write "go on" to me later today. If you ask me for something, I still do it.';

/** The card: the question with its two buttons, and the rest as words under it in the same message. */
export const limitBlocks = (words: { ask: string; more: string }) => [
  { kind: "ask", text: words.ask, detail: LIMIT_DETAIL, status: "pending", actions: [{ ...GO_ON }, { ...STOP_FOR_NOW }] },
  { kind: "text", text: words.more },
];

/** Where a Stick stands today: the business's date, what it spent that counts, since when, and the last "go on". */
export type Standing = { today: string; since: Date; spent: number; wentOnAt?: Date };
type Chat = { botId: string; threadId: string; spaceId: string; userId: string };
type Posted = { runId: string; messageId: string };
type StopRow = {
  bot_id: string; since: Date | string; thread_id: string; space_id: string; user_id: string; title: string;
  run_id: string | null; message_id: string | null; answer: string | null; went_on_at: Date | string | null; created_at: Date | string;
};

export type DayLimitDeps = {
  query: SqlQuery;
  /** Dollars a day for each Stick (keep-going.ts DEFAULT_POLICY.maxSpendPerDay). */
  limitUsd: number;
  /** Pushes a day for each Stick, as the settings have it now. */
  maxRounds: () => number;
  /** What this person wrote to the Stick after a moment, in that chat or the Stick's own, newest first. */
  wrote: (chat: Chat, after: Date) => Promise<Array<{ text: string; at: Date }>>;
  /** From when on a yes that this person typed counts; "never" while only a press on their phone does (held-sign-ins.ts). */
  typedCounts?: (userId: string) => Promise<Date | "never" | undefined>;
  /** Posts the card (limitBlocks) in the Stick's own chat, with no model turn. */
  postAsk: (chat: Chat, words: { ask: string; more: string }) => Promise<Posted | undefined>;
  closeAsk: (a: Posted & { answer: string }) => Promise<void>;
  /** Starts the Stick again in the chat where it stopped; throws when nothing may start now. */
  start: (chat: Chat, prompt: string) => Promise<void>;
  env?: NodeJS.ProcessEnv;
};

export class DayLimit {
  constructor(private readonly d: DayLimitDeps) {}

  /**
   * Where the Stick stands now. A "go on" that the owner typed after the last stop is taken here, and kept, unless
   * `readOnly`: a look-up (credits-look.ts) counts it and writes nothing.
   */
  async standing(botId: string, now: Date, readOnly = false): Promise<Standing> {
    const { today, start } = dayIn(await clockOf(this.d.query, botId, this.d.env), now);
    const stops = (await this.d.query(
      `SELECT * FROM sticks_day_stops WHERE bot_id = $1 AND (created_at >= $2::timestamptz OR went_on_at >= $2::timestamptz) ORDER BY created_at DESC`,
      [botId, start.toISOString()],
    )) as StopRow[];
    // Yesterday's card may be answered today: a "go on" counts from when it was said.
    const said = stops.flatMap((s) => (s.went_on_at ? [new Date(s.went_on_at)] : [])).filter((at) => at >= start);
    const last = stops[0];
    const typed = last && !last.went_on_at ? await this.typedGoOn(last, readOnly) : undefined;
    const again = [...said, ...(typed ? [typed] : [])].sort((a, b) => b.getTime() - a.getTime())[0];
    const since = again ?? start;
    return { today, since, spent: await spentSince(this.d.query, botId, since), ...(again ? { wentOnAt: again } : {}) };
  }

  /**
   * The Stick stopped at a limit (`rounds`: at the number of pushes): asks the owner once whether it should go on.
   * Returns whether a card went out. One row for a stretch, whichever limit came first, so the other never asks again.
   */
  async stopped(chat: Chat, s: Standing, title: string, rounds?: number): Promise<boolean> {
    const { query } = this.d;
    const work = workTitle(title);
    // The row is the claim: two runs that end together make one card.
    const won = (await query(
      `INSERT INTO sticks_day_stops (bot_id, since, thread_id, space_id, user_id, title)
       SELECT $1, $2::timestamptz, COALESCE((SELECT own.id FROM threads t JOIN threads own ON own."botId" = $1 WHERE t.id = $3 AND t."helperBotId" IS NOT NULL LIMIT 1), $3), $4, $5, $6
       ON CONFLICT (bot_id, since) DO NOTHING RETURNING thread_id`,
      [chat.botId, s.since.toISOString(), chat.threadId, chat.spaceId, chat.userId, work],
    )) as Array<{ thread_id: string }>;
    if (!won[0]) return false;
    // One question of this kind in the chat: yesterday's, never answered, is closed first.
    const old = (await query(
      `UPDATE sticks_day_stops SET answer = 'Not answered' WHERE bot_id = $1 AND since <> $2::timestamptz AND answer IS NULL RETURNING run_id, message_id`,
      [chat.botId, s.since.toISOString()],
    )) as Array<{ run_id: string | null; message_id: string | null }>;
    for (const o of old) if (o.run_id && o.message_id) await this.d.closeAsk({ runId: o.run_id, messageId: o.message_id, answer: "Not answered" });
    const words = limitWords(s.spent, this.d.limitUsd, work, s.wentOnAt !== undefined, rounds === undefined ? undefined : { had: rounds, max: this.d.maxRounds() });
    const posted = await this.d
      .postAsk({ ...chat, threadId: won[0].thread_id }, words)
      .catch((error) => {
        console.log(JSON.stringify({ msg: "day limit card not posted", bot: chat.botId, error: String(error) }));
        return undefined;
      });
    if (!posted) {
      // Nothing was asked, so the next run that ends may ask.
      await query(`DELETE FROM sticks_day_stops WHERE bot_id = $1 AND since = $2::timestamptz`, [chat.botId, s.since.toISOString()]);
      return false;
    }
    await query(`UPDATE sticks_day_stops SET run_id = $3, message_id = $4 WHERE bot_id = $1 AND since = $2::timestamptz`, [chat.botId, s.since.toISOString(), posted.runId, posted.messageId]);
    return true;
  }

  /** Takes the card's button (an askAnswerHooks hook). False for any other card. Only the person asked may answer, once. */
  async answer(input: { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string }, now: Date = new Date()): Promise<boolean> {
    const rows = (await this.d.query(`SELECT * FROM sticks_day_stops WHERE run_id = $1 AND message_id = $2`, [input.runId, input.messageId])) as StopRow[];
    const stop = rows[0];
    if (!stop) return false;
    if (stop.answer || stop.space_id !== input.spaceId || stop.user_id !== input.answeredByUserId) return true;
    const raw = input.answer.trim();
    const go = raw === GO_ON.id || saysGoOn(raw);
    // Words typed on the card that are no plain yes or no go to the Stick, as a message in the chat does (LIMIT_TASK).
    if (!go && raw !== STOP_FOR_NOW.id) return false;
    const label = go ? GO_ON.label : STOP_FOR_NOW.label;
    if (!(await this.settle(stop, label, go ? now : undefined))) return true;
    if (go) {
      try {
        await this.d.start({ botId: stop.bot_id, threadId: stop.thread_id, spaceId: stop.space_id, userId: stop.user_id }, wentOnPrompt(stop.title));
      } catch (error) {
        // Nothing starts during an update or while the AI is down: the card stays open, so they can press it again.
        await this.d.query(`UPDATE sticks_day_stops SET answer = NULL, went_on_at = NULL WHERE run_id = $1 AND message_id = $2`, [input.runId, input.messageId]);
        throw error;
      }
    }
    await this.d.closeAsk({ runId: input.runId, messageId: input.messageId, answer: label });
    return true;
  }

  private async settle(stop: StopRow, answer: string, wentOnAt: Date | undefined): Promise<boolean> {
    const rows = (await this.d.query(
      `UPDATE sticks_day_stops SET answer = $3, went_on_at = $4::timestamptz WHERE bot_id = $1 AND since = $2::timestamptz AND went_on_at IS NULL RETURNING 1`,
      [stop.bot_id, new Date(stop.since).toISOString(), answer, wentOnAt?.toISOString() ?? null],
    )) as unknown[];
    return rows.length > 0;
  }

  /** The newest plain yes or no the person typed since the stop; a yes counts from when they wrote it. */
  private async typedGoOn(stop: StopRow, readOnly: boolean): Promise<Date | undefined> {
    const chat = { botId: stop.bot_id, threadId: stop.thread_id, spaceId: stop.space_id, userId: stop.user_id };
    const counts = await this.d.typedCounts?.(chat.userId);
    if (counts === "never") return undefined;
    for (const m of await this.d.wrote(chat, new Date(Math.max(+new Date(stop.created_at), +(counts ?? 0))))) {
      if (saysGoOn(m.text)) {
        if (!readOnly) await this.settle(stop, GO_ON.label, m.at);
        return m.at;
      }
      if (m.text.trim().length <= 60 && NO.test(m.text)) return undefined;
    }
    return undefined;
  }

  // ---- one long run -----------------------------------------------------------------------------------------------

  private readonly watched = new Map<string, { mine?: string | undefined; checkedAt: number; toldAt: number; over: boolean }>();

  /**
   * For sticksTurnSteers (patch 0071), asked after each batch of a run's tools. A run nobody asked for that takes its
   * Stick past the limit is told to finish its step and stop. The lookup runs beside the run, so nothing waits for it.
   */
  steer = ({ runId }: { runId: string }, now: number = Date.now()): string | undefined => {
    const w = this.watched.get(runId) ?? { checkedAt: Number.NEGATIVE_INFINITY, toldAt: Number.NEGATIVE_INFINITY, over: false };
    this.watched.set(runId, w);
    if (w.over && now - w.toldAt >= REMIND_MS) {
      w.toldAt = now;
      return LIMIT_NOTE;
    }
    if (now - w.checkedAt >= CHECK_MS) {
      w.checkedAt = now;
      void this.look(runId, w, new Date(now)).catch(() => undefined);
    }
    return undefined;
  };

  private async look(runId: string, w: { mine?: string | undefined; over: boolean }, now: Date): Promise<void> {
    if (w.mine === undefined) {
      const rows = (await this.d.query(`SELECT "botId" AS bot, trigger FROM runs WHERE id = $1`, [runId])) as Array<{ bot: string; trigger: string }>;
      w.mine = rows[0]?.trigger === SELF_STARTED ? rows[0].bot : "";
    }
    if (w.mine) w.over = (await this.standing(w.mine, now)).spent >= this.d.limitUsd;
  }

  /** For runFinishedHooks: the run is over. */
  finished = (e: { runId: string }): void => void this.watched.delete(e.runId);
}
