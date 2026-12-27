// The tables of wakes.ts, on their own so the docker-move tool (sticks-org.ts) loads nothing else of it.
/** Which Stick was woken for each of Pulsar's wakes, so the same call twice starts one run. */
export const WAKES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_wakes (
  org_id text NOT NULL,
  wake text NOT NULL,
  try integer NOT NULL,
  bot_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, wake, try)
)`;
/** The cards with a letter on them. `words` is Pulsar's mark of the letter, never the letter. */
export const WAKE_CARDS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_wake_cards (
  run_id text NOT NULL,
  message_id text NOT NULL,
  bot_id text NOT NULL,
  wake text NOT NULL,
  words text NOT NULL,
  answer text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, message_id)
)`;
