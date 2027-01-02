// The tables of room-job-credits.ts, on their own so that sticks-org can carry them without the engine.

/**
 * One row per job from another business of the same owner. state: working, limit (it used its credits and asks whether to go
 * on), stopped (the owner said no) or done (handed in). `credits` is what it may use in all. The brief itself
 * is kept as a task (`task_id`), because those are encrypted.
 */
export const ROOM_JOBS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_room_jobs (
  org_id text NOT NULL,
  job text NOT NULL,
  bot_id text NOT NULL,
  user_id text NOT NULL,
  title text NOT NULL DEFAULT '',
  task_id text NOT NULL,
  credits integer NOT NULL,
  add_credits integer NOT NULL,
  state text NOT NULL DEFAULT 'working',
  limit_run_id text,
  limit_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, job)
)`;

/** Every run that worked on such a job, whichever Stick's it is: what they used is what the job used. */
export const ROOM_JOB_RUNS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_room_job_runs (
  run_id text PRIMARY KEY,
  org_id text NOT NULL,
  job text NOT NULL
)`;

/** $1 the run, $2 the business, $3 the job. Goes in the same transaction as the run, so its first step counts. */
export const KEEP_JOB_RUN_SQL = `INSERT INTO sticks_room_job_runs (run_id, org_id, job) VALUES ($1, $2, $3) ON CONFLICT (run_id) DO NOTHING`;
