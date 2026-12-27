// The table of weekend-brief.ts, on its own so the docker-move tool (sticks-org.ts) loads nothing else of it.

/**
 * One row for a weekend an owner was asked about, or spoke of first. `weekend` is its Saturday (YYYY-MM-DD), `until` the
 * first brief of it: the card is open no longer than that.
 */
export const WEEKEND_BRIEF_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_weekend_brief (
  bot_id text NOT NULL,
  weekend text NOT NULL,
  no_saturday boolean NOT NULL DEFAULT false,
  no_sunday boolean NOT NULL DEFAULT false,
  answered boolean NOT NULL DEFAULT false,
  run_id text,
  message_id text,
  until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bot_id, weekend)
)`;
