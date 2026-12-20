// How often Sticks fail, day by day (Ray 2026-12-19: "make sticks stable than" upstream; the proof he asked for).
//
// One read for the hub admin, GET /internal/reliability (engine secret only): for each of the last days, how many runs
// there were, how many failed, how many the engine cancelled because they sat stuck, the most common reasons runs
// failed, how often the engine started (every start is a restart or a deploy), how many jobs a start put back, and
// which background jobs gave up, and what the daily routine check found (routine-doctor.ts: routines that are broken or
// did not run when due), and how many routine ticks were skipped because the Stick was still busy (routine-busy-skip.ts,
// queue item 101), per day and per Stick, with the routines that have not run since their skips began, and how many runs
// ended with a change no check followed (checked-before-done.ts, queue item 102), per day and per Stick with their
// share of runs, and the tools that made those changes. Counts, ids, tool names and the first line of system errors
// only: never a message, a prompt or a name.
//
// Measure: the failed share of runs per week (failed + stuck-cancelled over all finished runs). The week of 9 to 12 Dec
// was 12 failed of 21. A change that makes Sticks steadier shows as that share going down and staying down while
// restarts go on, and as no dead jobs.
//
// Out of credit is not the engine failing (queue item 95, found by item 85: all 7 failed runs of 17 to 18 Dec were
// "Your credit balance is too low to access the Anthropic API"). A failed run whose error says the model account ran out
// of credit, or that the business's own credits refused the turn (a designed stop), is counted on an "account" line
// instead, and left out of the failed share and the reasons, so the share measures the engine. The model-account ones
// are also listed (run id and time only), so the hub owner sees that the account needs topping up.
import {
  STICKS_CREDIT_CAP_ERROR,
  STICKS_CREDITS_OUT_ERROR,
  STICKS_DAILY_CAP_ERROR,
} from "../../../packages/core/src/runs/run-error.ts";
import { HARNESS_EVENTS_TABLE_SQL } from "./harness.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ROUTINE_SKIPS_TABLE_SQL } from "./routine-busy-skip.js";
import { type Check, countByKind, latestCheck, PROBLEM_MEANINGS, type ProblemKind, problemsByDay } from "./routine-doctor.js";

export const ENGINE_STARTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_engine_starts (
  started_at timestamptz NOT NULL DEFAULT now(),
  jobs_restored integer NOT NULL DEFAULT 0
)`;
export const MAX_DAYS = 90;
export const REASON_CHARS = 120;
/** The newest model-account runs listed in the report. */
export const OUT_OF_CREDIT_LISTED = 20;
/** The tools listed as making the changes that runs left unchecked (for the review of checked-before-done.ts). */
export const UNCHECKED_TOOLS_LISTED = 20;
/**
 * What a model provider says when the account it bills has no credit left (case ignored, anywhere in the error).
 * Anthropic: "Your credit balance is too low to access the Anthropic API"; OpenAI: "insufficient_quota" / "You exceeded
 * your current quota"; OpenRouter and others: "insufficient credits".
 */
export const OUT_OF_CREDIT_PATTERNS: readonly string[] = [
  "credit balance is too low",
  "insufficient_quota",
  "exceeded your current quota",
  "insufficient credits",
];
/** The business's own credits refused the turn (patch 0018, 0048): a stop by design, not a failure. */
export const CREDITS_REFUSED_ERRORS: readonly string[] = [STICKS_CREDITS_OUT_ERROR, STICKS_DAILY_CAP_ERROR, STICKS_CREDIT_CAP_ERROR];

/** "model" when the model account ran out of credit, "credits" when the business's credits refused the turn. Pure; tested. */
export function accountKind(error: string | null | undefined): "model" | "credits" | null {
  const text = String(error ?? "");
  if (CREDITS_REFUSED_ERRORS.includes(text.trim())) return "credits";
  const lower = text.toLowerCase();
  return OUT_OF_CREDIT_PATTERNS.some((p) => lower.includes(p)) ? "model" : null;
}

/** The same test as accountKind, as SQL on the `error` column; $2 is the CREDITS_REFUSED_ERRORS array. */
const ACCOUNT_SQL = `CASE WHEN btrim(coalesce(error, '')) = ANY($2::text[]) THEN 'credits'
       WHEN ${OUT_OF_CREDIT_PATTERNS.map((p) => `strpos(lower(coalesce(error, '')), '${p.replace(/'/g, "''")}') > 0`).join(" OR ")}
       THEN 'model' END`;

export async function recordEngineStart(query: SqlQuery, jobsRestored: number, at: Date = new Date()): Promise<void> {
  await query(ENGINE_STARTS_TABLE_SQL);
  await query(`INSERT INTO sticks_engine_starts (started_at, jobs_restored) VALUES ($1, $2)`, [at, jobsRestored]);
  // Kept as long as the longest report.
  await query(`DELETE FROM sticks_engine_starts WHERE started_at < $1`, [new Date(at.getTime() - MAX_DAYS * 86_400_000)]);
}

export type Day = {
  day: string;
  runs: number;
  completed: number;
  /** Failed runs, the account ones below included. */
  failed: number;
  stuckCancelled: number;
  /** Failed because the model account ran out of credit (the hub owner tops it up). */
  outOfCredit: number;
  /** Stopped because the business's own credits or a Stick's limit refused the turn (by design). */
  creditsRefused: number;
  /**
   * Engine failures: failed (less the two account counts) + stuckCancelled, over every run that ended (completed,
   * failed or cancelled) less the account ones, 0 to 1.
   */
  failedShare: number;
  starts: number;
  jobsRestored: number;
  /** Routines that day's routine check found broken or late (the last check of the day; 0 when none ran). */
  routineProblems: number;
  /** Routine ticks skipped because the Stick was still busy (routine-busy-skip.ts). */
  routineSkips: number;
  /** Runs that ended with a change no check followed (an unchecked_end event, checked-before-done.ts). */
  uncheckedEnds: number;
  /** uncheckedEnds over every run that ended (completed, failed or cancelled), 0 to 1. */
  uncheckedShare: number;
};

/** One Stick's runs that ended with a change unchecked, over the report's days, most first (queue item 102). */
export type StickUnchecked = {
  stick: string;
  /** Runs of this Stick that ended (completed, failed or cancelled). */
  runs: number;
  unchecked: number;
  /** unchecked over runs, 0 to 1. */
  share: number;
  days: Array<{ day: string; runs: number; unchecked: number; share: number }>;
};

/** One Stick's skipped routine ticks over the report's days, most first. */
export type StickSkips = {
  stick: string;
  skips: number;
  /** How many of its routines had a tick skipped. */
  routines: number;
  /** Routines skipped at least NOT_RUN_MIN_SKIPS times that have not run since their first skip in these days: the Stick is
   * busy at every tick, so the routine never runs. */
  notRun: string[];
  days: Array<{ day: string; skips: number }>;
};

export type Report = {
  days: Day[];
  total: Omit<Day, "day">;
  /** Reasons for engine failures (account ones left out). */
  reasons: Array<{ reason: string; count: number }>;
  /** The model account ran out of credit: how many, the newest run ids and times, and when it last happened. */
  account: { outOfCredit: number; creditsRefused: number; lastOutOfCredit: string | null; runs: Array<{ id: string; at: string }> };
  deadJobs: Array<{ name: string; count: number }>;
  /** The latest daily routine check (null before the first), with a count per kind and what each kind means. */
  routines: (Check & { byKind: Record<ProblemKind, number>; meanings: Record<ProblemKind, string> }) | null;
  /** Skipped routine ticks per Stick (queue item 101); Sticks with none are left out. */
  skips: StickSkips[];
  /** Runs that ended with a change unchecked, per Stick (queue item 102); Sticks with none are left out. */
  unchecked: StickUnchecked[];
  /** The tools that made the changes left unchecked, most first: a read counted as a change shows up here. */
  uncheckedTools: Array<{ tool: string; count: number }>;
};

/** A routine needs this many skipped ticks, and no run since the first, before it counts as never running. */
export const NOT_RUN_MIN_SKIPS = 2;

type SkipRow = { day: string; stick: string; routine: string; skips: number | string; notRun: boolean };
/** Ended runs and those of them with an unchecked_end, per day (the run's) and Stick. */
type UncheckedRow = { day: string; stick: string; runs: number | string; unchecked: number | string };

type StatusRow = { day: string; status: string; stuck: boolean; account?: "model" | "credits" | null; count: number | string };
type AccountRun = { id: string; at: string | Date };
type StartRow = { day: string; starts: number | string; restored: number | string };

/** The report from the grouped rows. Pure; tested. */
export function summarise(
  statusRows: StatusRow[],
  startRows: StartRow[],
  reasons: Array<{ reason: string; count: number | string }>,
  deadJobs: Array<{ name: string; count: number | string }>,
  routineDays: Array<{ day: string; problems: number }> = [],
  routineCheck: Check | null = null,
  outOfCreditRuns: AccountRun[] = [],
  skipRows: SkipRow[] = [],
  uncheckedRows: UncheckedRow[] = [],
  uncheckedTools: Array<{ tool: string; count: number | string }> = [],
): Report {
  const days = new Map<string, Day>();
  const dayOf = (day: string) => {
    let found = days.get(day);
    if (!found) {
      found = {
        day,
        runs: 0,
        completed: 0,
        failed: 0,
        stuckCancelled: 0,
        outOfCredit: 0,
        creditsRefused: 0,
        failedShare: 0,
        starts: 0,
        jobsRestored: 0,
        routineProblems: 0,
        routineSkips: 0,
        uncheckedEnds: 0,
        uncheckedShare: 0,
      };
      days.set(day, found);
    }
    return found;
  };
  const ended = new Map<string, number>();
  for (const row of statusRows) {
    const day = dayOf(String(row.day).slice(0, 10));
    const count = Number(row.count) || 0;
    day.runs += count;
    if (row.status === "completed") day.completed += count;
    if (row.status === "failed") day.failed += count;
    if (row.status === "failed" && row.account === "model") day.outOfCredit += count;
    if (row.status === "failed" && row.account === "credits") day.creditsRefused += count;
    if (row.status === "cancelled" && row.stuck) day.stuckCancelled += count;
    if (row.status === "completed" || row.status === "failed" || row.status === "cancelled") {
      ended.set(day.day, (ended.get(day.day) ?? 0) + count);
    }
  }
  for (const row of startRows) {
    const day = dayOf(String(row.day).slice(0, 10));
    day.starts += Number(row.starts) || 0;
    day.jobsRestored += Number(row.restored) || 0;
  }
  for (const row of routineDays) dayOf(String(row.day).slice(0, 10)).routineProblems = Number(row.problems) || 0;
  const sticks = new Map<string, { skips: number; routines: Map<string, { skips: number; notRun: boolean }>; days: Map<string, number> }>();
  for (const row of skipRows) {
    const skips = Number(row.skips) || 0;
    const day = String(row.day).slice(0, 10);
    dayOf(day).routineSkips += skips;
    let stick = sticks.get(row.stick);
    if (!stick) {
      stick = { skips: 0, routines: new Map(), days: new Map() };
      sticks.set(row.stick, stick);
    }
    stick.skips += skips;
    stick.days.set(day, (stick.days.get(day) ?? 0) + skips);
    const routine = stick.routines.get(row.routine) ?? { skips: 0, notRun: Boolean(row.notRun) };
    routine.skips += skips;
    stick.routines.set(row.routine, routine);
  }
  const share = (bad: number, all: number) => (all > 0 ? Math.round((bad / all) * 1000) / 1000 : 0);
  const unchecked = new Map<string, { runs: number; unchecked: number; days: Map<string, { runs: number; unchecked: number }> }>();
  for (const row of uncheckedRows) {
    const runs = Number(row.runs) || 0;
    const count = Number(row.unchecked) || 0;
    const day = String(row.day).slice(0, 10);
    dayOf(day).uncheckedEnds += count;
    let stick = unchecked.get(row.stick);
    if (!stick) {
      stick = { runs: 0, unchecked: 0, days: new Map() };
      unchecked.set(row.stick, stick);
    }
    stick.runs += runs;
    stick.unchecked += count;
    const onDay = stick.days.get(day) ?? { runs: 0, unchecked: 0 };
    onDay.runs += runs;
    onDay.unchecked += count;
    stick.days.set(day, onDay);
  }
  const sorted = [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
  const accountOf = (d: Day) => d.outOfCredit + d.creditsRefused;
  const engineBad = (d: Day) => d.failed - accountOf(d) + d.stuckCancelled;
  for (const day of sorted) {
    day.failedShare = share(engineBad(day), (ended.get(day.day) ?? 0) - accountOf(day));
    day.uncheckedShare = share(day.uncheckedEnds, ended.get(day.day) ?? 0);
  }
  const sum = (pick: (d: Day) => number) => sorted.reduce((total, d) => total + pick(d), 0);
  const allEnded = [...ended.values()].reduce((a, b) => a + b, 0);
  const total = {
    runs: sum((d) => d.runs),
    completed: sum((d) => d.completed),
    failed: sum((d) => d.failed),
    stuckCancelled: sum((d) => d.stuckCancelled),
    outOfCredit: sum((d) => d.outOfCredit),
    creditsRefused: sum((d) => d.creditsRefused),
    failedShare: share(sum(engineBad), allEnded - sum(accountOf)),
    starts: sum((d) => d.starts),
    jobsRestored: sum((d) => d.jobsRestored),
    routineProblems: sum((d) => d.routineProblems),
    routineSkips: sum((d) => d.routineSkips),
    uncheckedEnds: sum((d) => d.uncheckedEnds),
    uncheckedShare: share(sum((d) => d.uncheckedEnds), allEnded),
  };
  const skips: StickSkips[] = [...sticks.entries()]
    .map(([stick, found]) => ({
      stick,
      skips: found.skips,
      routines: found.routines.size,
      notRun: [...found.routines.entries()]
        .filter(([, r]) => r.notRun && r.skips >= NOT_RUN_MIN_SKIPS)
        .map(([id]) => id)
        .sort(),
      days: [...found.days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, count]) => ({ day, skips: count })),
    }))
    .sort((a, b) => b.skips - a.skips || a.stick.localeCompare(b.stick));
  return {
    days: sorted,
    total,
    reasons: reasons.filter((r) => accountKind(r.reason) === null).map((r) => ({ reason: r.reason, count: Number(r.count) || 0 })),
    account: {
      outOfCredit: total.outOfCredit,
      creditsRefused: total.creditsRefused,
      lastOutOfCredit: outOfCreditRuns[0] ? new Date(outOfCreditRuns[0].at).toISOString() : null,
      runs: outOfCreditRuns.map((r) => ({ id: String(r.id), at: new Date(r.at).toISOString() })),
    },
    deadJobs: deadJobs.map((r) => ({ name: r.name, count: Number(r.count) || 0 })),
    routines: routineCheck ? { ...routineCheck, byKind: countByKind(routineCheck.problems), meanings: PROBLEM_MEANINGS } : null,
    skips,
    unchecked: [...unchecked.entries()]
      .filter(([, found]) => found.unchecked > 0)
      .map(([stick, found]) => ({
        stick,
        runs: found.runs,
        unchecked: found.unchecked,
        share: share(found.unchecked, found.runs),
        days: [...found.days.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([day, d]) => ({ day, runs: d.runs, unchecked: d.unchecked, share: share(d.unchecked, d.runs) })),
      }))
      .sort((a, b) => b.unchecked - a.unchecked || a.stick.localeCompare(b.stick)),
    uncheckedTools: uncheckedTools.map((r) => ({ tool: r.tool, count: Number(r.count) || 0 })),
  };
}

/** Days asked for, between 1 and MAX_DAYS (7 when unset or not a number). Pure; tested. */
export function daysFrom(value: string | undefined): number {
  const days = Number(value);
  if (!Number.isFinite(days) || days < 1) return 7;
  return Math.min(MAX_DAYS, Math.floor(days));
}

export async function reliabilityReport(query: SqlQuery, days: number, now: Date = new Date()): Promise<Report> {
  const since = new Date(now.getTime() - days * 86_400_000);
  await query(ENGINE_STARTS_TABLE_SQL);
  // A stuck cancel carries its status line in `error` (upstream expireStuckRun); a person's stop leaves it empty.
  const statusRows = (await query(
    `SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, status,
            (status = 'cancelled' AND coalesce(error, '') <> '') AS stuck,
            CASE WHEN status = 'failed' THEN ${ACCOUNT_SQL} END AS account, count(*)::int AS count
       FROM runs WHERE "createdAt" >= $1 GROUP BY 1, 2, 3, 4`,
    [since, CREDITS_REFUSED_ERRORS],
  )) as StatusRow[];
  const startRows = (await query(
    `SELECT to_char(date_trunc('day', started_at), 'YYYY-MM-DD') AS day, count(*)::int AS starts,
            coalesce(sum(jobs_restored), 0)::int AS restored
       FROM sticks_engine_starts WHERE started_at >= $1 GROUP BY 1`,
    [since],
  )) as StartRow[];
  // Engine failures only: the account ones have their own line, so they don't push real reasons out of the top 10.
  const reasons = (await query(
    `SELECT left(split_part(coalesce(error, ''), E'\\n', 1), ${REASON_CHARS}) AS reason, count(*)::int AS count
       FROM runs WHERE status = 'failed' AND "createdAt" >= $1 AND (${ACCOUNT_SQL}) IS NULL
      GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 10`,
    [since, CREDITS_REFUSED_ERRORS],
  )) as Array<{ reason: string; count: number }>;
  const outOfCredit = (await query(
    `SELECT id, "createdAt" AS at FROM runs
      WHERE status = 'failed' AND "createdAt" >= $1 AND (${ACCOUNT_SQL}) = 'model'
      ORDER BY "createdAt" DESC LIMIT ${OUT_OF_CREDIT_LISTED}`,
    [since, CREDITS_REFUSED_ERRORS],
  )) as AccountRun[];
  const dead = (await query(
    `SELECT name, count(*)::int AS count FROM sticks_jobs WHERE state = 'dead' AND updated_at >= $1 GROUP BY name ORDER BY 2 DESC, 1`,
    [since],
  )) as Array<{ name: string; count: number }>;
  return summarise(
    statusRows,
    startRows,
    reasons,
    dead,
    await problemsByDay(query, since),
    await latestCheck(query),
    outOfCredit,
    await skipsSince(query, since),
    ...(await uncheckedSince(query, since)),
  );
}

/**
 * Runs that ended since `since`, per day (the run's start, as the rest of the report) and Stick, with how many of them
 * wrote an unchecked_end (queue item 102); and the tools those events name, most first. An event counts once per run.
 */
export async function uncheckedSince(
  query: SqlQuery,
  since: Date,
): Promise<[UncheckedRow[], Array<{ tool: string; count: number }>]> {
  await query(HARNESS_EVENTS_TABLE_SQL);
  const rows = (await query(
    `WITH u AS (SELECT DISTINCT run FROM sticks_harness_events WHERE kind = 'unchecked_end' AND at >= $1 AND run <> '')
     SELECT to_char(date_trunc('day', r."createdAt"), 'YYYY-MM-DD') AS day, coalesce(r."botId", '') AS stick,
            count(*)::int AS runs, count(u.run)::int AS unchecked
       FROM runs r LEFT JOIN u ON u.run = r.id::text
      WHERE r."createdAt" >= $1 AND r.status IN ('completed', 'failed', 'cancelled')
      GROUP BY 1, 2 ORDER BY 1, 2`,
    [since],
  )) as UncheckedRow[];
  const tools = (await query(
    `SELECT t AS tool, count(*)::int AS count
       FROM sticks_harness_events, unnest(string_to_array(tool, ',')) AS t
      WHERE kind = 'unchecked_end' AND at >= $1 AND t <> ''
      GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${UNCHECKED_TOOLS_LISTED}`,
    [since],
  )) as Array<{ tool: string; count: number }>;
  return [rows, tools];
}

/**
 * Skipped routine ticks per day, Stick and routine since `since` (queue item 101). notRun: the routine still exists
 * and has not run since its first skipped tick in these days (a routine skipped once and run since is fine).
 */
export async function skipsSince(query: SqlQuery, since: Date): Promise<SkipRow[]> {
  await query(ROUTINE_SKIPS_TABLE_SQL);
  const rows = (await query(
    `WITH s AS (
       SELECT day, stick, routine, skips, min(first_due) OVER (PARTITION BY routine) AS first_due
         FROM sticks_routine_skips WHERE day >= $1::date
     )
     SELECT to_char(s.day, 'YYYY-MM-DD') AS day, s.stick, s.routine, s.skips,
            (r.id IS NOT NULL AND (r."lastRunAt" IS NULL OR r."lastRunAt" < s.first_due)) AS "notRun"
       FROM s LEFT JOIN routines r ON r.id = s.routine
      ORDER BY 1, 2, 3`,
    [since.toISOString().slice(0, 10)],
  )) as SkipRow[];
  return rows.map((row) => ({ ...row, day: String(row.day).slice(0, 10), skips: Number(row.skips) || 0, notRun: Boolean(row.notRun) }));
}
