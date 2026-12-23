// A second try for the two routines every owner gets from the engine (queue item 76, Ray 2026-12-15).
// Ray's Stick reported one failed Morning brief run and one failed Personalise me run in a week. Upstream retries a
// routine run only when the model itself had a passing error; any other failure (Pulsar's credit service slow or
// down at 07:30, the engine restarting mid-run, a model reply that broke) just fails. For the Morning brief that is
// a lost morning; for Personalise me it is worse, because the invite is offered once ever (personalize.ts).
// So a failed run of either gets one more try, 12 minutes later, through upstream's own routine retry (it checks the
// routine is still on, still the same owner's, and that no later run has come, and it never retries a retry).
// Not retried: a real credits refusal (out of credits, a daily cap, the Stick's share used up), which a second try
// would only repeat, and a run that already posted a reply, so the owner never gets the same brief twice.
import { STICKS_CREDIT_CAP_ERROR, STICKS_CREDITS_OUT_ERROR, STICKS_DAILY_CAP_ERROR, STICKS_PLAN_STOPPED_ERROR } from "../../../packages/core/src/runs/run-error.ts";
import { BRIEF_NAME } from "./lead-stick.js";
import { PERSONALIZE_NAME } from "./personalize.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export const SECOND_TRY_ROUTINES: readonly string[] = [BRIEF_NAME, PERSONALIZE_NAME];
/** Upstream's own routine retry delay (run-routines.ts), so both kinds of retry come at the same time. */
export const SECOND_TRY_DELAY_MS = 12 * 60_000;
const FINAL_ERRORS: readonly string[] = [STICKS_CREDITS_OUT_ERROR, STICKS_DAILY_CAP_ERROR, STICKS_CREDIT_CAP_ERROR, STICKS_PLAN_STOPPED_ERROR];

type FailedRun = { trigger: string; routineId: string | null; retryOfRunId: string | null; error: string | null; name: string | null };

/**
 * For runFinishedHooks: when a failed run is a Morning brief or Personalise me run that may be tried again, asks
 * `retry` (upstream's routine.retry job) for one more try. Answers whether it did.
 */
export async function secondTryAfterFailure(
  query: SqlQuery,
  retry: (runId: string, at: Date) => Promise<unknown>,
  event: { runId: string; outcome: string; threadId: string },
  now: Date = new Date(),
): Promise<boolean> {
  if (event.outcome !== "failed") return false;
  const rows = (await query(
    `SELECT r."trigger", r."routineId", r."retryOfRunId", r."error", ro.name
       FROM runs r LEFT JOIN routines ro ON ro.id = r."routineId"
      WHERE r.id = $1`,
    [event.runId],
  )) as FailedRun[];
  const run = rows[0];
  if (!run || run.trigger !== "routine" || !run.routineId || run.retryOfRunId) return false;
  if (!run.name || !SECOND_TRY_ROUTINES.includes(run.name)) return false;
  const error = run.error ?? "";
  if (FINAL_ERRORS.some((text) => error.includes(text))) return false;
  const replies = (await query(`SELECT 1 FROM messages WHERE "threadId" = $1 AND "runId" = $2 AND role = 'bot' LIMIT 1`, [
    event.threadId,
    event.runId,
  ])) as unknown[];
  if (replies.length) return false;
  await retry(event.runId, new Date(now.getTime() + SECOND_TRY_DELAY_MS));
  return true;
}
