// The tables of stories.ts, on their own so the docker-move tool (sticks-org.ts) loads nothing else of it.

/** A business's news site that Sticks write for. `live`: the owner's switch, checked stories go up by themselves. */
export const STORY_SITES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_story_sites (
  space_id text NOT NULL,
  repo text NOT NULL,
  name text NOT NULL,
  address text NOT NULL DEFAULT '',
  live boolean NOT NULL DEFAULT false,
  live_by text,
  live_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_id, repo)
)`;

/**
 * One row per story. state: writing, asked (the card waits for the owner), building (on a branch, the site's host tries it),
 * live, down (taken off again), dropped (the owner didn't want it) or failed.
 */
export const STORIES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_stories (
  id text PRIMARY KEY,
  space_id text NOT NULL,
  repo text NOT NULL,
  bot_id text NOT NULL,
  user_id text NOT NULL,
  story text NOT NULL,
  topic text NOT NULL,
  pages jsonb NOT NULL DEFAULT '[]',
  facts jsonb NOT NULL DEFAULT '[]',
  draft jsonb,
  doubts jsonb NOT NULL DEFAULT '[]',
  stops text[] NOT NULL DEFAULT '{}',
  state text NOT NULL DEFAULT 'writing',
  why text NOT NULL DEFAULT '',
  tries integer NOT NULL DEFAULT 1,
  path text,
  branch text,
  sha text,
  run_id text,
  message_id text,
  by_owner boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  moved_at timestamptz NOT NULL DEFAULT now(),
  live_at timestamptz
)`;
