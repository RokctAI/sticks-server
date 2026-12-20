// Skip a routine tick while its Stick is still busy (queue item 87, an idea from Mercury, MIT, 2026-12-17).
// Upstream already keeps one routine from stacking its own ticks (a tick still pending or working takes the next
// one's place). It does not stop many different routines from queueing behind one long run of the same Stick: each
// routine run waits for the chat to be free, so after a long run or an outage a Stick works through a pile of
// stale ticks, one after another, and is late for everything people ask in between.
// So a routine due while its Stick is busy skips that tick (the schedule is kept, upstream's routine gate, patch
// 0006), and the skip is logged. Busy means the Stick has a run queued or working that started before the tick was
// due and is still moving; a run waiting for a later retry time is not busy, and neither is a question waiting on a
// person, because the Stick does nothing until they answer.
// Only routines that come round often skip: change watches, and timers that last ran less than 6 hours before this
// tick. A daily or weekly routine (a Morning brief) still waits and runs once the Stick is free, as before, because a
// skip would lose a whole day.
// Each skip is also counted, per day, Stick and routine (queue item 101, recordSkip below), so the reliability report
// (reliability.ts, GET /internal/reliability) shows a Stick that is busy at every tick, whose routine never runs.
import type { SqlQuery } from "./plugin-draft-store.js";

/** A run started less than this before the tick was due is the same moment (two routines due at 09:00). */
export const BUSY_SINCE_MS = 60_000;
/** A run not updated for this long is not working any more (a dead row); it never holds routines back. */
export const BUSY_STALE_MS = 30 * 60_000;
/** A routine that last ran less than this before the tick comes round often, so one skipped tick costs little. */
export const OFTEN_MS = 6 * 60 * 60_000;
/** Upstream's WORKING_RUN_STATUSES (run-state.ts): the Stick is working on these. */
export const WORKING_STATUSES: readonly string[] = ["queued", "leased", "running"];

type Routine = { id: string; botId: string; spaceId: string };
type RoutineRow = { watch: boolean; lastRunAt: Date | string | null };
type BusyRow = { id: string; trigger: string; createdAt: Date | string };

/** Skip counts are kept this many days, as long as the longest reliability report (reliability.ts MAX_DAYS). */
export const SKIPS_KEEP_DAYS = 90;

/**
 * A routine needs this many skipped ticks, and no run since the first, before it counts as never running: the Stick is
 * busy at every tick. The reliability report (skips[].notRun) and the daily routine check (always_busy) both use it.
 */
export const NOT_RUN_MIN_SKIPS = 2;

/** One row per day, Stick and routine: how many ticks were skipped, and the first and last skipped tick that day. */
export const ROUTINE_SKIPS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_routine_skips (
  day date NOT NULL,
  stick text NOT NULL,
  routine text NOT NULL,
  skips integer NOT NULL DEFAULT 0,
  first_due timestamptz NOT NULL,
  last_due timestamptz NOT NULL,
  PRIMARY KEY (day, stick, routine)
)`;

/** Why a tick was skipped, for the log line. */
export type BusySkip = { routine: string; stick: string; due: string; busy_run: string; busy_trigger: string };

/** Whether this routine comes round often enough that a skipped tick costs little. */
export function comesOften(row: RoutineRow | undefined, due: Date): boolean {
  if (!row) return false;
  if (row.watch) return true;
  if (row.lastRunAt == null) return false;
  const last = new Date(row.lastRunAt).getTime();
  return Number.isFinite(last) && due.getTime() - last < OFTEN_MS;
}

/** The Stick's oldest run that keeps it busy at `due`, or undefined when it is free. */
export async function busyRun(query: SqlQuery, botId: string, due: Date, now: Date = new Date()): Promise<BusyRow | undefined> {
  const rows = (await query(
    `SELECT id, "trigger", "createdAt" FROM runs
      WHERE "botId" = $1 AND status IN (${WORKING_STATUSES.map((s) => `'${s}'`).join(", ")})
        AND "createdAt" <= $2 AND "updatedAt" >= $3 AND ("wakeAt" IS NULL OR "wakeAt" <= $4)
      ORDER BY "createdAt" LIMIT 1`,
    [botId, new Date(due.getTime() - BUSY_SINCE_MS), new Date(now.getTime() - BUSY_STALE_MS), now],
  )) as BusyRow[];
  return rows[0];
}

/**
 * Count one skipped tick under the UTC day it was due (queue item 101), and drop counts older than SKIPS_KEEP_DAYS.
 * The table is made at engine start (engine.ts) and again by the report, so a test database needs no setup.
 */
export async function recordSkip(query: SqlQuery, skip: BusySkip): Promise<void> {
  const due = new Date(skip.due);
  await query(
    `INSERT INTO sticks_routine_skips (day, stick, routine, skips, first_due, last_due) VALUES ($1::date, $2, $3, 1, $4, $4)
     ON CONFLICT (day, stick, routine) DO UPDATE SET skips = sticks_routine_skips.skips + 1,
       first_due = LEAST(sticks_routine_skips.first_due, EXCLUDED.first_due),
       last_due = GREATEST(sticks_routine_skips.last_due, EXCLUDED.last_due)`,
    [due.toISOString().slice(0, 10), skip.stick, skip.routine, due],
  );
  await query(`DELETE FROM sticks_routine_skips WHERE day < $1::date`, [
    new Date(due.getTime() - SKIPS_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10),
  ]);
}

/**
 * For upstream's routineGates: false (skip this tick) when the routine comes round often and its Stick is busy.
 * Any error in the check answers true, so a failed check never stops a routine. `log` gets one call per skip (the log
 * line and the count); a failing `log` never turns a skip into a run.
 */
export function busyGate(query: SqlQuery, log: (skip: BusySkip) => unknown, now: () => Date = () => new Date()) {
  return async (routine: Routine, due: Date): Promise<boolean> => {
    let skip: BusySkip;
    try {
      const rows = (await query(`SELECT watch IS NOT NULL AS watch, "lastRunAt" FROM routines WHERE id = $1`, [routine.id])) as RoutineRow[];
      if (!comesOften(rows[0], due)) return true;
      const busy = await busyRun(query, routine.botId, due, now());
      if (!busy) return true;
      skip = { routine: routine.id, stick: routine.botId, due: due.toISOString(), busy_run: busy.id, busy_trigger: busy.trigger };
    } catch {
      return true;
    }
    await Promise.resolve()
      .then(() => log(skip))
      .catch(() => undefined);
    return false;
  };
}
