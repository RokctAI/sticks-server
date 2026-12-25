// The tables of mail-tracking.ts, on their own so the docker-move tool (sticks-org.ts) loads nothing else of it.

/**
 * One row per email a Stick waits for; the row goes when the waiting ends.
 * kind: "reply" an answer in the conversation of an email the Stick sent, "sender" any email from one address, "paper"
 * an email with a quote's or invoice's number in its subject (one mailed from the app, not by a Stick).
 * state: "waiting"; "came" it is in and its Stick is about to be woken; "judging" its Stick looks whether 30 days without
 * an answer matter; "asked" the owner has a card.
 */
export const MAIL_TRACKING_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_mail_tracking (
  id text PRIMARY KEY,
  bot_id text NOT NULL,
  thread_id text NOT NULL,
  user_id text NOT NULL,
  run_id text,
  app text NOT NULL,
  kind text NOT NULL,
  conversation text,
  address text,
  paper text,
  mail_id text,
  who text NOT NULL,
  subject text NOT NULL DEFAULT '',
  about text,
  state text NOT NULL DEFAULT 'waiting',
  news jsonb,
  judge_run text,
  ask_run text,
  ask_message text,
  since timestamptz NOT NULL,
  until timestamptz NOT NULL
)`;
export const MAIL_TRACKING_INDEX_SQL = `CREATE INDEX IF NOT EXISTS sticks_mail_tracking_user ON sticks_mail_tracking (user_id, app)`;

/** When each mailbox was last looked in, and where to go on (an IMAP mailbox's place). app "papers": a business's quotes and invoices. */
export const MAIL_LOOKS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_mail_looks (
  user_id text NOT NULL,
  app text NOT NULL,
  looked_at timestamptz NOT NULL,
  place jsonb,
  PRIMARY KEY (user_id, app)
)`;
