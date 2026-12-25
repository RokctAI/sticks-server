// Which look a Stick wears (Ray 2026-12-25: "V1 should still live in the app as base level? V2 as transformation", then
// "Earned for good", "Decide" on how many jobs, and "Chief of staff must always in the transformation"). Every Stick
// starts as v1. After V2_JOBS good jobs it is v2 and stays v2, whatever happens later. A chief of staff and the hub's
// senior chief of staff are v2 from their first day.
//
// A good job is one of these, and the same job counts once:
//  - a job on the team board that is done, or that waited in "For your review" for a week and nobody sent it back;
//  - something a person asked in a chat that the Stick finished with real work (a reply that used tools), unless a job on
//    the board covers it;
//  - its timed work, once a day at most, so a look at a mailbox every quarter of an hour is not a hundred jobs.
// Not good: a job on the board opened again after it was finished, and a reply with a thumbs-down or "That was wrong".
// The board does not keep that a job was opened again, so ticketMovedHooks (patch 0102) tells us. Of jobs from before
// that patch nobody can tell any more; they count.
//
// sticks_v2_jobs holds ids and times only, never what a job was about. It is a ledger because upstream's rows go away
// (a cleared chat, a deleted job) and what a Stick has earned doesn't.
import { effectiveKind } from "./hiring.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { REPLY_FEEDBACK_TABLE_SQL } from "./reply-feedback.js";
import { WRONG_MARKS_TABLE_SQL } from "./wrong-marks.js";

/** One good job each working day makes four weeks. */
export const V2_JOBS = 20;
/** A job left this long in "For your review" was not sent back. */
export const REVIEW_DAYS = 7;

export const V2_JOBS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_v2_jobs (
  job_id text PRIMARY KEY,
  bot_id text NOT NULL,
  run_id text,
  at timestamptz NOT NULL,
  sent_back boolean NOT NULL DEFAULT false
)`;
export const V2_JOBS_INDEX_SQL = `CREATE INDEX IF NOT EXISTS sticks_v2_jobs_bot ON sticks_v2_jobs (bot_id)`;
/** The Sticks that are v2. A row is never taken away or changed. */
export const V2_LOOKS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_v2_looks (
  bot_id text PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now()
)`;

const FINISHED = new Set(["review", "done", "closed"]);
const OPEN = new Set(["todo", "doing"]);

/** Whether a move on the board sends a finished job back to the Stick. */
export const sendsBack = (from: string, to: string): boolean => FINISHED.has(from) && OPEN.has(to);

async function ensureV2Tables(query: SqlQuery): Promise<void> {
  await ensureTable(query, V2_JOBS_TABLE_SQL);
  await ensureTable(query, V2_JOBS_INDEX_SQL);
  await ensureTable(query, V2_LOOKS_TABLE_SQL);
}

/** A job was moved on the board: sent back, it doesn't count, also when it is finished later. */
export async function jobMoved(query: SqlQuery, move: { ticketId: string; botId: string | null; from: string; to: string }): Promise<void> {
  if (!move.botId || !sendsBack(move.from, move.to)) return;
  await ensureV2Tables(query);
  await query(
    `INSERT INTO sticks_v2_jobs (job_id, bot_id, at, sent_back) VALUES ('ticket:' || $1::text, $2, now(), true)
     ON CONFLICT (job_id) DO UPDATE SET sent_back = true`,
    [move.ticketId, move.botId],
  );
}

/** Sticks that can still earn it. */
const LEARNING = `(SELECT b.id FROM bots b WHERE b."archivedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM sticks_v2_looks l WHERE l.bot_id = b.id))`;
const WORKED = `EXISTS (SELECT 1 FROM messages m WHERE m."runId" = r.id AND m.role = 'bot' AND jsonb_path_exists(m.blocks, '$[*] ? (@.kind == "steps")'))`;

const BOARD_JOBS_SQL = `INSERT INTO sticks_v2_jobs (job_id, bot_id, at)
  SELECT 'ticket:' || t.id, t."assigneeBotId", COALESCE(t."completedAt", t."updatedAt") FROM tickets t
   WHERE t."assigneeBotId" IN ${LEARNING}
     AND ((t.status IN ('done', 'closed') AND t."completedAt" IS NOT NULL) OR (t.status = 'review' AND t."updatedAt" < $1::timestamptz))
  ON CONFLICT (job_id) DO NOTHING`;

const CHAT_JOBS_SQL = `INSERT INTO sticks_v2_jobs (job_id, bot_id, run_id, at)
  SELECT 'run:' || r.id, r."botId", r.id, r."completedAt" FROM runs r
   WHERE r."botId" IN ${LEARNING} AND r.trigger = 'user' AND r.status = 'completed' AND r."completedAt" IS NOT NULL AND ${WORKED}
     AND NOT EXISTS (SELECT 1 FROM tickets t WHERE (t."assigneeBotId" = r."botId" OR t."createdByBotId" = r."botId")
           AND (t."createdAt" BETWEEN COALESCE(r."startedAt", r."createdAt") AND r."completedAt"
             OR t."completedAt" BETWEEN COALESCE(r."startedAt", r."createdAt") AND r."completedAt"))
  ON CONFLICT (job_id) DO NOTHING`;

const TIMED_JOBS_SQL = `INSERT INTO sticks_v2_jobs (job_id, bot_id, run_id, at)
  SELECT DISTINCT ON (r."botId", r."completedAt"::date) 'day:' || r."botId" || ':' || r."completedAt"::date, r."botId", r.id, r."completedAt" FROM runs r
   WHERE r."botId" IN ${LEARNING} AND r.trigger = 'routine' AND r.status = 'completed' AND r."completedAt" IS NOT NULL AND ${WORKED}
   ORDER BY r."botId", r."completedAt"::date, r."completedAt"
  ON CONFLICT (job_id) DO NOTHING`;

/** The newest vote on any reply of the run decides; a thumbs-up after a thumbs-down brings the job back. */
const VOTES_SQL = `UPDATE sticks_v2_jobs j SET sent_back = v.down
  FROM (SELECT DISTINCT ON (e."runId") e."runId" AS run_id, f.vote < 0 AS down FROM sticks_reply_feedback f JOIN events e ON e.id = f.event_id
         WHERE e."runId" IS NOT NULL ORDER BY e."runId", f.created_at DESC) v
 WHERE j.run_id = v.run_id AND j.sent_back <> v.down`;
const WRONG_SQL = `UPDATE sticks_v2_jobs j SET sent_back = true
  FROM sticks_wrong_marks w JOIN events e ON e.id = w.event_id WHERE j.run_id = e."runId" AND NOT j.sent_back`;

const EARNED_SQL = `INSERT INTO sticks_v2_looks (bot_id)
  SELECT j.bot_id FROM sticks_v2_jobs j WHERE NOT j.sent_back AND j.bot_id IN ${LEARNING} GROUP BY j.bot_id HAVING count(*) >= $1
  ON CONFLICT (bot_id) DO NOTHING RETURNING bot_id`;

type Row = { id: string; spawnKey: string | null; description: string | null; parentBotId: string | null; parentSpawnKey: string | null; parentDescription: string | null };
const isChief = (r: Row) =>
  effectiveKind(r, r.parentBotId ? { spawnKey: r.parentSpawnKey, description: r.parentDescription } : undefined) === "chief";
const STICKS = `SELECT b.id, b."spawnKey", b.description, b."parentBotId", p."spawnKey" AS "parentSpawnKey", p.description AS "parentDescription"
  FROM bots b LEFT JOIN bots p ON p.id = b."parentBotId"`;

/** Counts the jobs finished since the last look, past work included, and answers the Sticks that became v2 just now. */
export async function ensureV2Looks(query: SqlQuery, now: Date = new Date()): Promise<string[]> {
  await ensureV2Tables(query);
  await ensureTable(query, REPLY_FEEDBACK_TABLE_SQL);
  await ensureTable(query, WRONG_MARKS_TABLE_SQL);
  const chiefs = ((await query(`${STICKS} WHERE b."archivedAt" IS NULL`, [])) as Row[]).filter(isChief).map((r) => r.id);
  const became = (await query(
    `INSERT INTO sticks_v2_looks (bot_id) SELECT unnest($1::text[]) ON CONFLICT (bot_id) DO NOTHING RETURNING bot_id`,
    [chiefs],
  )) as Array<{ bot_id: string }>;
  await query(BOARD_JOBS_SQL, [new Date(now.getTime() - REVIEW_DAYS * 24 * 3600_000)]);
  await query(CHAT_JOBS_SQL, []);
  await query(TIMED_JOBS_SQL, []);
  await query(VOTES_SQL, []);
  await query(WRONG_SQL, []);
  const earned = (await query(EARNED_SQL, [V2_JOBS])) as Array<{ bot_id: string }>;
  return [...became, ...earned].map((r) => r.bot_id);
}

export type StickLook = { id: string; v2: boolean; jobs: number };

/** The look of every Stick in the spaces this person is in, with its good jobs so far. */
export async function stickLooks(query: SqlQuery, userId: string): Promise<{ needed: number; sticks: StickLook[] }> {
  await ensureV2Tables(query);
  const rows = (await query(
    `SELECT s.*, EXISTS (SELECT 1 FROM sticks_v2_looks l WHERE l.bot_id = s.id) AS v2,
            (SELECT count(*)::int FROM sticks_v2_jobs j WHERE j.bot_id = s.id AND NOT j.sent_back) AS jobs
       FROM (${STICKS} WHERE b."archivedAt" IS NULL AND b."spaceId" IN (SELECT "spaceId" FROM space_members WHERE "userId" = $1) ORDER BY b."createdAt", b.id) s`,
    [userId],
  )) as Array<Row & { v2: boolean; jobs: number }>;
  // A chief made a moment ago is v2 before the next look.
  return { needed: V2_JOBS, sticks: rows.map((r) => ({ id: r.id, v2: r.v2 || isChief(r), jobs: r.jobs })) };
}
