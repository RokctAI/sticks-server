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
 * For upstream's routineGates: false (skip this tick) when the routine comes round often and its Stick is busy.
 * Any error answers true, so a failed check never stops a routine. `log` gets one line per skip.
 */
export function busyGate(query: SqlQuery, log: (skip: BusySkip) => void, now: () => Date = () => new Date()) {
  return async (routine: Routine, due: Date): Promise<boolean> => {
    try {
      const rows = (await query(`SELECT watch IS NOT NULL AS watch, "lastRunAt" FROM routines WHERE id = $1`, [routine.id])) as RoutineRow[];
      if (!comesOften(rows[0], due)) return true;
      const busy = await busyRun(query, routine.botId, due, now());
      if (!busy) return true;
      log({ routine: routine.id, stick: routine.botId, due: due.toISOString(), busy_run: busy.id, busy_trigger: busy.trigger });
      return false;
    } catch {
      return true;
    }
  };
}
