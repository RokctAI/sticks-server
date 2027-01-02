// The table of call-card.ts, on its own so the docker-move tool (sticks-org.ts) loads nothing else of it.

/**
 * One row per person a Stick asks somebody to call. It holds ids only: what the card says is kept as a task that no run has
 * (words), encrypted like every task.
 * answer: null (the card is open, or comes again at again_at), "spoke", "no_answer", "wont" or "ended".
 */
export const CALL_CARD_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_call_card (
  id text PRIMARY KEY,
  bot_id text NOT NULL,
  user_id text NOT NULL,
  words text NOT NULL,
  run_id text NOT NULL,
  message_id text NOT NULL,
  tries integer NOT NULL DEFAULT 0,
  again_at timestamptz,
  answer text,
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz
)`;
