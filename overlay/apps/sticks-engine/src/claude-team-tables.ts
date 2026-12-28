// The tables of claude-team.ts.

/**
 * One row per person who connected their own Claude Code task: the address of that task and the token that only starts
 * it, sealed. `running`: the dev team may hand out work. `refused`: Anthropic didn't take the token any more.
 */
export const CLAUDE_LINKS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_claude_links (
  user_id text PRIMARY KEY,
  task_id text NOT NULL,
  sealed text NOT NULL,
  running boolean NOT NULL DEFAULT true,
  refused boolean NOT NULL DEFAULT false,
  asked_at timestamptz,
  reported_on text,
  connected_at timestamptz NOT NULL DEFAULT now()
)`;

/**
 * One row per queue item handed to Claude Code. state: starting (the start is on its way), waiting (the plan's limit),
 * working, review (the draft is with the security reviewer), ready, stuck or stopped. `sha`: the draft's commit that was
 * sent back; only a newer one is looked at. `fix`: what to mend, while it is sent back.
 */
export const CLAUDE_JOBS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_claude_jobs (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  item integer NOT NULL,
  title text NOT NULL,
  repo text NOT NULL,
  what text NOT NULL,
  state text NOT NULL DEFAULT 'starting',
  repairs integer NOT NULL DEFAULT 0,
  fix text,
  sha text,
  pr integer,
  pr_url text,
  session_url text,
  why text NOT NULL DEFAULT '',
  reviewed boolean NOT NULL DEFAULT false,
  retry_at timestamptz,
  fired_at timestamptz,
  state_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
)`;
/** One piece of work at a time for each person, and an item never twice at once, whoever asks at the same moment. */
export const CLAUDE_JOBS_ONE_SQL = `CREATE UNIQUE INDEX IF NOT EXISTS sticks_claude_jobs_one ON sticks_claude_jobs (user_id) WHERE state IN ('starting', 'waiting', 'working', 'review')`;
export const CLAUDE_JOBS_ITEM_SQL = `CREATE UNIQUE INDEX IF NOT EXISTS sticks_claude_jobs_item ON sticks_claude_jobs (item) WHERE state IN ('starting', 'waiting', 'working', 'review')`;
