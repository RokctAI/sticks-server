// The table of connect-card.ts, on its own so the docker-move tool (sticks-org.ts) loads nothing else of it.

/**
 * One row per card "X isn't connected": who it is for, what they need, and how it ended. answer: null (the card is
 * open), "connected", "go_on" or "not_now".
 */
export const CONNECT_CARD_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_connect_card (
  id text PRIMARY KEY,
  bot_id text NOT NULL,
  user_id text NOT NULL,
  need text NOT NULL,
  run_id text NOT NULL,
  message_id text NOT NULL,
  answer text,
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz
)`;
