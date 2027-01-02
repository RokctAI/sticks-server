// Each Stick starts the day from a summary of its chat (Ray's ruling of 14 November 2026, and 27 December: "Tomorrow il start
// as if I started a new chat even though stick would be having summary of old one"). The person's chat stays whole: nothing
// is deleted, folded or changed on a screen. Only what the Stick reads word for word begins anew, and an older message is
// still found with its own look-up (search_history, read_history).
//
//   1. When: in the night of the business's own clock (day-limit.ts clockOf), from midnight to six, before its morning brief.
//      The engine looks every quarter of an hour. What a night didn't get to, or a night the engine was off, waits for the
//      next one: which chats are due is read from the chats themselves, so nothing is kept about it.
//   2. What: every chat of a Stick with a person that holds messages from before today that are not in its summary yet. They
//      go in with upstream's own summariser (compactHistory, on the cheapest model, uncharged: patch 0135). Messages of
//      today stay word for word.
//   3. A chat is left for a later look while its Stick (or a helper of it) is at work, while a question or an approval waits
//      for the person, and while somebody wrote in the last half hour. A question nobody answered for three days holds
//      nothing any more, and a card that the engine put up by itself (a tender, an old project) never does.
//   4. Not here: group chats and chats from outside apps, which upstream never summarises; a live lesson's host, which goes
//      with its lesson; a Stick that is archived.
// STICKS_DAY_SUMMARY=off stops it at the next start of the engine, without a release. Chats that were summarised stay so.
import { dayIn } from "./day-limit.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { notPrivateSql } from "./private-stick-key.js";

export const LOOK_EVERY_MS = 15 * 60_000;
/** The night: these first hours of the business's day. */
export const NIGHT_HOURS = 6;
const QUIET_MINUTES = 30;
const WAIT_HOLDS_DAYS = 3;
/** Messages older than this start no summary by themselves: a chat nobody uses is left as it is. */
const BACK_DAYS = 8;
const PAGE = 500;
/** Summaries made side by side, over all businesses. */
const AT_ONCE = 4;
/** A chat whose summary fails is tried this often in one night, so that a fault doesn't cost a summary each quarter hour. */
export const TRIES_A_NIGHT = 3;

export const daySummaryOn = (env: NodeJS.ProcessEnv): boolean => env.STICKS_DAY_SUMMARY?.trim().toLowerCase() !== "off";

/**
 * What a summary keeps (patch 0142), for the nightly one and for that of a long chat. It is all the Stick has the next
 * morning, so what is still open comes first, and no "tomorrow" is left that means another day by then.
 */
export const KEEP =
  "The assistant works from this summary alone the next time, while the person still sees the whole chat. " +
  "Begin with a part called 'Still open' and keep in it, until a later message ends it: work that is not finished and how far it is; " +
  "what was promised, by whom, to whom and by when; each question that still waits for an answer, and from whom; appointments, deadlines and dates. " +
  "Then what was decided or agreed, how the person wants things done, and the other facts. " +
  "In front of each message stands when it was sent. Work out every 'today', 'tomorrow', 'Friday' or 'next week' from that and write the date. " +
  "Copy names, amounts, numbers, times and addresses exactly as they stand, and never work out a figure yourself. " +
  "When a later message changed something, keep the newest. Say that something was done only when the chat shows it was. " +
  "Leave out small talk, and of finished work keep only the result.";

/** When a message was sent, on a business's clock: "Sat, 26 Dec 2026, 14:05". Pure; tested. */
export function stampIn(tz: string): (at: Date) => string {
  const words = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return (at) => words.format(at);
}

/** The start of the business's day when it is night there now, or undefined. Pure; tested. */
export function nightOf(tz: string, now: Date): Date | undefined {
  const { start } = dayIn(tz, now);
  return now.getTime() - start.getTime() < NIGHT_HOURS * 3_600_000 ? start : undefined;
}

/** The thread fields that say how far a chat is summarised. */
export type ThreadCursor = { nextMessageSeq: number; historyCompactedUpToSeq: number | null; historyCompactionSummary: string | null };

/**
 * Runs upstream's summariser, 50 messages at a time, until every message up to `through` is in the summary (the last one
 * when it isn't given), or until a round makes no progress. Returns the summary and whether it got there.
 */
export async function summariseThrough(
  compact: (threadId: string, through?: number) => Promise<void>,
  readThread: (threadId: string) => Promise<ThreadCursor>,
  threadId: string,
  through?: number,
  maxRounds = 40,
): Promise<{ summary: string; whole: boolean }> {
  for (let round = 0; ; round++) {
    const t = await readThread(threadId);
    const reached = t.historyCompactedUpToSeq ?? -1;
    const whole = reached >= (through ?? t.nextMessageSeq - 1);
    if (whole || round >= maxRounds) return { summary: t.historyCompactionSummary ?? "", whole };
    await compact(threadId, through);
    if (((await readThread(threadId)).historyCompactedUpToSeq ?? -1) === reached) return { summary: t.historyCompactionSummary ?? "", whole: false };
  }
}

/** Chats with something from before now that isn't in their summary. */
const DUE_SQL = `SELECT t.id, b.id AS bot, s."organizationId" AS org, t."memberBotId" IS NOT NULL AS private
  FROM threads t JOIN bots b ON b.id = COALESCE(t."botId", t."memberBotId") JOIN spaces s ON s.id = t."spaceId"
 WHERE t.id > $1 AND b."archivedAt" IS NULL AND t."nextMessageSeq" - 1 > COALESCE(t."historyCompactedUpToSeq", -1)
   AND NOT EXISTS (SELECT 1 FROM sticks_lesson_runs l WHERE l.stick_id = b.id) AND ${notPrivateSql('b."spawnKey"')}
   AND EXISTS (SELECT 1 FROM messages m WHERE m."threadId" = t.id AND m.seq > COALESCE(t."historyCompactedUpToSeq", -1)
                AND m."createdAt" >= $2::timestamp(3) - interval '${BACK_DAYS} days')
 ORDER BY t.id LIMIT ${PAGE}`;

/**
 * One chat, right before it is summarised: its last message from before today, and whether it is held. A card that the engine
 * posted has a run of its own that never worked (trigger "routine" without a routine, tender-ask-store.ts); of those only the
 * card of a Stick that is stuck, or at its limit for the day, is in the middle of something.
 */
const LOOK_SQL = `SELECT
  (SELECT max(m.seq) FROM messages m WHERE m."threadId" = t.id AND m.seq > COALESCE(t."historyCompactedUpToSeq", -1) AND m."createdAt" < $2::timestamp(3)) AS through,
  EXISTS (SELECT 1 FROM messages m WHERE m."threadId" = t.id AND m."createdAt" > $3::timestamp(3) - interval '${QUIET_MINUTES} minutes') AS talking,
  EXISTS (SELECT 1 FROM runs r LEFT JOIN runs o ON o.id = r."delegatedFromRunId"
           WHERE (r."threadId" = t.id OR o."threadId" = t.id) AND (r.status IN ('queued', 'leased', 'running')
             OR (r.status IN ('waiting_input', 'waiting_takeover') AND r."updatedAt" > $3::timestamp(3) - interval '${WAIT_HOLDS_DAYS} days'
                 AND (r.trigger <> 'routine' OR r."routineId" IS NOT NULL
                      OR EXISTS (SELECT 1 FROM sticks_stuck_cards c WHERE c.run_id = r.id) OR EXISTS (SELECT 1 FROM sticks_day_stops d WHERE d.run_id = r.id))))) AS busy
  FROM threads t WHERE t.id = $1`;

export type DayChat = { id: string; bot: string; org: string; private: boolean };
export type NightDeps = {
  query: SqlQuery;
  /** The clock of the business a Stick is in. */
  clock: (stickId: string) => Promise<string>;
  /** Puts every message up to `through` in the chat's summary. */
  summarise: (chatId: string, through: number) => Promise<{ summary: string; whole: boolean }>;
  /** Writes the summary away in the business's own Pulsar as well (section 7 of the interface). Unset: nothing to write to. */
  remember?: (input: { chatId: string; day: string; facts: string }) => Promise<void>;
  /** True while the engine is about to be updated, or while there is no model to ask. */
  stop?: () => boolean;
};
export type NightResult = { summarised: number; held: number; failed: { chatId: string; step: "summarise" | "remember"; message: string }[] };

/** The looks of the night. One at a time: a look that is still busy when the next is due goes on alone. */
export class NightSummaries {
  private busy = false;
  private tries = new Map<string, { night: string; times: number }>();
  constructor(private readonly d: NightDeps) {}

  async look(at = new Date()): Promise<NightResult> {
    const result: NightResult = { summarised: 0, held: 0, failed: [] };
    if (this.busy) return result;
    this.busy = true;
    try {
      const began = Date.now();
      /** A chat is looked at right before its turn, which may be a while after the look began. */
      const now = () => new Date(at.getTime() + Date.now() - began);
      const clocks = new Map<string, string>();
      for (let after = ""; !this.d.stop?.(); ) {
        const page = (await this.d.query(DUE_SQL, [after, at.toISOString()])) as DayChat[];
        const due: DayChat[] = [];
        for (const chat of page) {
          // One clock for a business, whichever of its Sticks is asked first.
          const tz = clocks.get(chat.org) ?? (await this.d.clock(chat.bot));
          clocks.set(chat.org, tz);
          if (nightOf(tz, at)) due.push(chat);
        }
        await Promise.all(
          Array.from({ length: AT_ONCE }, async () => {
            for (let chat = due.shift(); chat && !this.d.stop?.(); chat = due.shift()) await this.one(chat, clocks.get(chat.org)!, now(), result);
          }),
        );
        if (page.length < PAGE) break;
        after = page[page.length - 1]!.id;
      }
      return result;
    } finally {
      this.busy = false;
    }
  }

  private async one(chat: DayChat, tz: string, now: Date, result: NightResult): Promise<void> {
    const start = nightOf(tz, now);
    if (!start) return;
    const night = start.toISOString();
    const tried = this.tries.get(chat.id);
    const times = tried?.night === night ? tried.times : 0;
    if (times >= TRIES_A_NIGHT) return;
    let step: "summarise" | "remember" = "summarise";
    try {
      const [state] = (await this.d.query(LOOK_SQL, [chat.id, night, now.toISOString()])) as Array<{ through: number | null; talking: boolean; busy: boolean }>;
      if (!state || state.through === null) return;
      if (state.talking || state.busy) {
        result.held += 1;
        return;
      }
      const { summary, whole } = await this.d.summarise(chat.id, Number(state.through));
      if (!whole) throw new Error("the summary stopped before the end of the day");
      this.tries.delete(chat.id);
      result.summarised += 1;
      // A member's private chat with a Stick is nobody else's, so no copy leaves it.
      if (!this.d.remember || chat.private || !summary) return;
      step = "remember";
      await this.d.remember({ chatId: chat.id, day: dayIn(tz, new Date(start.getTime() - 1)).today, facts: summary });
    } catch (error) {
      if (step === "summarise") this.tries.set(chat.id, { night, times: times + 1 });
      result.failed.push({ chatId: chat.id, step, message: error instanceof Error ? error.message : String(error) });
    }
  }
}
