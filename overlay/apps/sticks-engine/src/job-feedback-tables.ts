// The tables of job-feedback.ts, on their own so that the docker-move tool (sticks-org.ts) loads nothing else of it.

/**
 * One row per answer. A Good has only its time and the role: nobody can tell whose it was. A Not good has the chat and the
 * person's own line as well, encrypted, and whose they are, so that the person can take them back. After KEEP_DAYS everything
 * but the time, the role and the answer is emptied.
 */
export const JOB_FEEDBACK_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_job_feedback (
  id text PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  role text NOT NULL,
  good boolean NOT NULL,
  bot_id text,
  user_id text,
  message_id text,
  chat text,
  line text,
  UNIQUE (user_id, message_id)
)`;

/** When a person last saw the card, over all their Sticks, businesses and phones. */
export const JOB_FEEDBACK_ASKS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_job_feedback_asks (
  person text PRIMARY KEY,
  message_id text NOT NULL,
  shown_at timestamptz NOT NULL,
  answered_at timestamptz
)`;

/** Whether a business's owner lets the other people there be asked. No row: they are not. */
export const JOB_FEEDBACK_STAFF_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_job_feedback_staff (
  org_id text PRIMARY KEY,
  staff boolean NOT NULL,
  set_by text NOT NULL,
  set_at timestamptz NOT NULL DEFAULT now()
)`;

/** Every time somebody at Sticks Platforms opened a chat that was sent. */
export const JOB_FEEDBACK_OPENED_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_job_feedback_opened (
  feedback_id text NOT NULL,
  by_person text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
)`;
