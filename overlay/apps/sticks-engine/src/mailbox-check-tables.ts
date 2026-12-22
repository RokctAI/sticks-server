// The table of mailbox-check.ts, on its own so the docker-move tool (sticks-org.ts) loads nothing else of it.

/**
 * One row per chief of staff and owner: the owner's answer to "may I check your mailbox by myself?" and the two
 * routines that do it. state: "asked" (the card is open), "on" or "off". No row: not asked yet.
 */
export const MAILBOX_CHECK_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_mailbox_check (
  bot_id text NOT NULL,
  user_id text NOT NULL,
  state text NOT NULL,
  inbox_routine text,
  replies_routine text,
  run_id text,
  message_id text,
  answered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bot_id, user_id)
)`;
