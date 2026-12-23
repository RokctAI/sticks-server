// A Stick that gave a job to a helper waits for it (agent queue item 809). The Stick's turn ends as soon as the helper
// has started, so keep-going saw a finished run with open work and pushed the Stick on a minute later: it could do the
// helper's job a second time, and had used up its tries when the result came. Now nothing is pushed while a helper of
// that chat works or its result is on its way. The result comes back as a run in the chat, and that run's end is looked
// at like any other.
//
// No result may ever come: the helper asks something and waits for days, or it dies. So the wait is written down, in
// the Stick's row of sticks_keep_going (it survives a restart and moves with its business), and looked at every minute.
// Once no helper is at work any more and the chat is quiet, the run that was kept waiting is looked at after all.
import { KEEP_GOING_TABLE_SQL } from "./keep-going.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export type Waiting = { runId: string; spaceId: string; threadId: string; botId: string };

/** How often the waits are looked at. */
export const HELPER_LOOK_EVERY_MS = 60_000;
/** A helper that has been around longer than this holds nothing up any more, whatever it says it is doing. */
export const HELPER_MAX_HOURS = 2;
/** A run at work renews its lease every minute, so one that was silent this long is dead or stuck. */
const SILENT_MINUTES = 30;
/** A helper that ended hands its result over within seconds; the engine tries again when that fails, but not for ever. */
const HANDOVER_MINUTES = 10;

// For a table made before this column was in KEEP_GOING_TABLE_SQL.
const HELD_COLUMN_SQL = `ALTER TABLE sticks_keep_going ADD COLUMN IF NOT EXISTS helper_waits jsonb NOT NULL DEFAULT '{}'::jsonb`;
// Upstream's times are kept in UTC, without a zone.
const AGO = (span: string) => `(now() AT TIME ZONE 'UTC') - interval '${span}'`;
const AT_WORK = `r.status IN ('queued', 'leased', 'running') AND r."updatedAt" > ${AGO(`${SILENT_MINUTES} minutes`)}`;

export type HelperWaitDeps = {
  query: SqlQuery;
  /** Takes back the Stick's pushes in this chat that haven't started yet; how many there were. */
  dropPushes: (e: Waiting) => Promise<number>;
};

export class HelperWait {
  constructor(private readonly d: HelperWaitDeps) {}

  async ensure(): Promise<void> {
    await this.d.query(KEEP_GOING_TABLE_SQL, []);
    await this.d.query(HELD_COLUMN_SQL, []);
  }

  /** Whether a helper that this chat started is at work, or its result is on its way. One that waits for an answer isn't. */
  async atWork(e: Waiting): Promise<boolean> {
    const rows = (await this.d.query(
      `SELECT 1 FROM runs r LEFT JOIN messages m ON m.id = r."sourceMessageId"
        WHERE r."botId" = $1 AND r."createdAt" > ${AGO(`${HELPER_MAX_HOURS} hours`)} AND (
          (r.trigger = 'helper' AND m."threadId" = $2 AND ((${AT_WORK})
            OR (r.status IN ('completed', 'failed', 'cancelled') AND r."botOutcomeReturnedAt" IS NULL AND r."completedAt" > ${AGO(`${HANDOVER_MINUTES} minutes`)})))
          OR (r.trigger = 'helper_result' AND r."threadId" = $2 AND ${AT_WORK}))
        LIMIT 1`,
      [e.botId, e.threadId],
    )) as unknown[];
    return rows.length > 0;
  }

  /** The run that ended waits for the helper. A push from before the helper started is taken back, and not counted. */
  async hold(e: Waiting, now: Date): Promise<void> {
    await this.d.query(
      `INSERT INTO sticks_keep_going (bot_id, last_outcome, helper_waits) VALUES ($1, 'helper at work', jsonb_build_object($2::text, $3::jsonb))
       ON CONFLICT (bot_id) DO UPDATE SET last_outcome = EXCLUDED.last_outcome, helper_waits = sticks_keep_going.helper_waits || EXCLUDED.helper_waits, updated_at = now()`,
      [e.botId, e.threadId, JSON.stringify({ runId: e.runId, spaceId: e.spaceId, at: now.toISOString() })],
    );
    const dropped = await this.d.dropPushes(e);
    if (!dropped) return;
    await this.d.query(
      `UPDATE sticks_keep_going SET state = state || jsonb_build_object(
         'continuesToday', GREATEST(0, COALESCE((state->>'continuesToday')::int, 0) - $2::int),
         'triesOnSignature', GREATEST(0, COALESCE((state->>'triesOnSignature')::int, 0) - $2::int),
         'lastContinueAt', 0) WHERE bot_id = $1`,
      [e.botId, dropped],
    );
  }

  /** Nothing waits in this chat any more. */
  async release(e: Waiting): Promise<void> {
    await this.d.query(`UPDATE sticks_keep_going SET helper_waits = helper_waits - $2::text WHERE bot_id = $1 AND helper_waits ? $2::text`, [e.botId, e.threadId]);
  }

  /**
   * Looks at every wait. One whose helper is at work, or whose chat is busy, stays: the run in the chat is looked at
   * when it ends. When a person pressed Stop meanwhile, the Stick isn't started again. Any other goes to `go`.
   */
  async look(d: { paused: (e: Waiting) => Promise<boolean>; go: (e: Waiting) => Promise<unknown> }): Promise<number> {
    const rows = (await this.d.query(
      `SELECT k.bot_id, w.key AS thread_id, w.value AS wait FROM sticks_keep_going k, jsonb_each(k.helper_waits) w WHERE k.helper_waits <> '{}'::jsonb LIMIT 500`,
      [],
    )) as Array<{ bot_id: string; thread_id: string; wait: { runId: string; spaceId: string; at: string } }>;
    let went = 0;
    for (const { bot_id, thread_id, wait } of rows) {
      const e: Waiting = { runId: wait.runId, spaceId: wait.spaceId, threadId: thread_id, botId: bot_id };
      try {
        if ((await d.paused(e)) || (await this.atWork(e)) || (await this.busy(e))) continue;
        const stopped = await this.stopped(e, wait.at);
        // The take is the claim: a run that ends in this moment looks for itself.
        const mine = (await this.d.query(
          `UPDATE sticks_keep_going SET helper_waits = helper_waits - $2::text WHERE bot_id = $1 AND helper_waits->$2::text->>'runId' = $3 RETURNING 1`,
          [bot_id, thread_id, e.runId],
        )) as unknown[];
        if (!mine.length || stopped) continue;
        await d.go(e);
        went++;
      } catch (error) {
        console.log(JSON.stringify({ msg: "helper wait not looked at", bot: bot_id, run: e.runId, error: String(error) }));
      }
    }
    return went;
  }

  private async busy(e: Waiting): Promise<boolean> {
    const rows = (await this.d.query(
      `SELECT 1 FROM runs r WHERE r."threadId" = $1 AND r."botId" = $2 AND ${AT_WORK} AND (r."wakeAt" IS NULL OR r."wakeAt" <= now() AT TIME ZONE 'UTC') LIMIT 1`,
      [e.threadId, e.botId],
    )) as unknown[];
    return rows.length > 0;
  }

  /** Upstream leaves the error of a run empty when a person stopped it, and fills it when it ended a stuck one itself. */
  private async stopped(e: Waiting, since: string): Promise<boolean> {
    const rows = (await this.d.query(
      `SELECT 1 FROM runs r LEFT JOIN messages m ON m.id = r."sourceMessageId"
        WHERE r."botId" = $1 AND (r."threadId" = $2 OR (r.trigger = 'helper' AND m."threadId" = $2))
          AND r.status = 'cancelled' AND COALESCE(r.error, '') = '' AND r."completedAt" >= $3::timestamptz AT TIME ZONE 'UTC' LIMIT 1`,
      [e.botId, e.threadId, since],
    )) as unknown[];
    return rows.length > 0;
  }
}
