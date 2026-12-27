// The table of code-jobs.ts, on its own so the docker-move tool (sticks-org.ts) loads nothing else of it.

/**
 * One row per code job a Stick asked for. state: asked (the card waits), working, limit (it used its credits and asks
 * whether to go on), done, stopped or declined. `credits` is what it may use in all, 0 without a limit; `step` what it is doing now.
 */
export const CODE_JOBS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_code_jobs (
  id text PRIMARY KEY,
  bot_id text NOT NULL,
  user_id text NOT NULL,
  title text NOT NULL,
  question text NOT NULL,
  job text NOT NULL,
  repo text NOT NULL,
  change text NOT NULL,
  credits integer NOT NULL,
  add_credits integer NOT NULL,
  state text NOT NULL DEFAULT 'asked',
  run_id text,
  message_id text,
  limit_run_id text,
  limit_message_id text,
  branch text,
  pr integer,
  pr_url text,
  files text[] NOT NULL DEFAULT '{}',
  step_kind text NOT NULL DEFAULT 'start',
  step_text text NOT NULL DEFAULT '',
  result text NOT NULL DEFAULT '',
  used_credits double precision,
  nudged boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  ended_at timestamptz,
  merged_at timestamptz
)`;
