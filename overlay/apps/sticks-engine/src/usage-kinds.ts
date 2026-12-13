// Usage by kind of work (Ray 2026-12-13, from Duet; render approved "Ok do it"): the Usage page can filter to
// chats and tasks, briefs and check-ins, scheduled work, or meetings, so By Stick shows who used the credits on
// that kind. Plain code over our own credit runs joined to the engine's runs (trigger and routine name). The
// answer has the same shape as usage/breakdown, so the app reads it the same way.
import type { SqlQuery } from "./plugin-draft-store.js";
import { FOLLOW_UP_NAME } from "./follow-up-watch.js";
import { BRIEF_NAME, INBOX_WATCH_NAME } from "./lead-stick.js";
import { REVIEW_NAME } from "./weekly-review.js";

export type WorkKind = "chats" | "briefs" | "scheduled" | "meetings";
export const WORK_KINDS: WorkKind[] = ["chats", "briefs", "scheduled", "meetings"];

const CHAT_TRIGGERS = new Set(["user", "messaging", "phone_call", "call_end", "reaction", "resume", "created", "media", "purchase"]);
const BRIEF_ROUTINES = new Set([BRIEF_NAME, INBOX_WATCH_NAME, FOLLOW_UP_NAME, REVIEW_NAME]);

/** One run's kind. A run by a board seat is a meeting; briefs and check-ins are their named routines. Pure; tested. */
export function workKind(run: { trigger: string | null; routine: string | null; meeting: boolean }): WorkKind {
  if (run.meeting) return "meetings";
  if (run.routine && BRIEF_ROUTINES.has(run.routine)) return "briefs";
  if (CHAT_TRIGGERS.has(run.trigger ?? "user")) return "chats";
  return "scheduled";
}

type Row = { bot: string | null; bot_name: string | null; trigger: string | null; routine: string | null; model: string | null; used: string | number; day: string; usage: Record<string, unknown> | null };

const tokensOf = (u: Record<string, unknown> | null) =>
  u ? ["input", "output", "cacheRead", "cacheWrite"].reduce((a, k) => a + (typeof u[k] === "number" ? (u[k] as number) : 0), 0) : 0;

/** Rows of one kind summed like usage/breakdown: totals, each day, by Stick and by model (dollars). Pure; tested. */
export function summarise(rows: Row[], kind: WorkKind, meetingBots: Set<string>, range: string) {
  const mine = rows.filter((r) => workKind({ trigger: r.trigger, routine: r.routine, meeting: !!r.bot && meetingBots.has(r.bot) }) === kind);
  const usd = (r: Row) => Number(r.used) / 1_000_000;
  const add = <K>(m: Map<K, { runs: number; costUsd: number; tokens: number }>, k: K, r: Row) => {
    const x = m.get(k) ?? { runs: 0, costUsd: 0, tokens: 0 };
    x.runs++;
    x.costUsd += usd(r);
    x.tokens += tokensOf(r.usage);
    m.set(k, x);
  };
  const days = new Map<string, { runs: number; costUsd: number; tokens: number }>();
  const bots = new Map<string, { runs: number; costUsd: number; tokens: number }>();
  const models = new Map<string, { runs: number; costUsd: number; tokens: number }>();
  const names = new Map<string, string>();
  for (const r of mine) {
    add(days, r.day, r);
    if (r.bot) {
      add(bots, r.bot, r);
      if (r.bot_name) names.set(r.bot, r.bot_name);
    }
    add(models, r.model ?? "", r);
  }
  return {
    range,
    kind,
    totals: { runs: mine.length, modelCalls: mine.length, costUsd: mine.reduce((a, r) => a + usd(r), 0), totalTokens: mine.reduce((a, r) => a + tokensOf(r.usage), 0) },
    overTime: [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, v]) => ({ date, costUsd: v.costUsd, totalTokens: v.tokens })),
    bots: [...bots.entries()].sort(([, a], [, b]) => b.costUsd - a.costUsd).map(([id, v]) => ({ id, name: names.get(id) ?? "", runs: v.runs, modelCalls: v.runs, costUsd: v.costUsd, totalTokens: v.tokens, deleted: !names.has(id) })),
    models: [...models.entries()].sort(([, a], [, b]) => b.costUsd - a.costUsd).map(([model, v]) => ({ model, modelCalls: v.runs, costUsd: v.costUsd, totalTokens: v.tokens })),
  };
}

/** One space's credit runs since [since], with each run's trigger, routine, model and Stick. */
export async function usageByKind(query: SqlQuery, spaceId: string, kind: WorkKind, since: Date, range: string, botId?: string) {
  const rows = (await query(
    `SELECT COALESCE(c.stick_id, ru."botId") AS bot, b.name AS bot_name, ru.trigger, ro.name AS routine, ru."modelId" AS model,
            c.used_micros AS used, to_char(c.created_at, 'YYYY-MM-DD') AS day, c.usage
       FROM sticks_credit_runs c JOIN runs ru ON ru.id = c.run_id
       LEFT JOIN routines ro ON ro.id = ru."routineId" LEFT JOIN bots b ON b.id = ru."botId"
      WHERE ru."spaceId" = $1 AND c.created_at >= $2 AND ($3::text IS NULL OR ru."botId" = $3)`,
    [spaceId, since, botId ?? null],
  )) as Row[];
  const seats = (await query(`SELECT seats FROM sticks_board_sittings WHERE space_id = $1`, [spaceId]).catch(() => [])) as Array<{ seats: Record<string, string> | null }>;
  const meetingBots = new Set(seats.flatMap((s) => Object.values(s.seats ?? {})));
  return summarise(rows, kind, meetingBots, range);
}
