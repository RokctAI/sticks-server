/** The private chats that are there (private-stick.ts). A row goes last, when nothing else of its chat is left. */
export const PRIVATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_private (
  space_id text PRIMARY KEY,
  bot_id text NOT NULL,
  user_id text NOT NULL,
  org_id text NOT NULL,
  home_space text NOT NULL,
  started_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  ending_at timestamptz,
  tries integer NOT NULL DEFAULT 0,
  ids jsonb NOT NULL DEFAULT '{}'::jsonb
)`;
/** One at a time for each person; one that is being deleted doesn't count. */
export const PRIVATE_ONE_SQL = `CREATE UNIQUE INDEX IF NOT EXISTS sticks_private_one ON sticks_private (org_id, user_id) WHERE ending_at IS NULL`;
