// The table of mailbox-check.ts, on its own so the docker-move tool (sticks-org.ts) loads nothing else of it.

/**
 * One row per chief of staff, owner and mailbox app ("gmail" or "email"): whether it reads every new email there, and the
 * routines that do it. state: "on" or "off". No row: off, which is how it starts. run_id and message_id are of the question
 * card that owners got until 2026-12-25; mailboxPass closes those still open and forgets their rows ("asked").
 */
export const MAILBOX_CHECK_TABLE_SQL = `DO $$ BEGIN
  CREATE TABLE IF NOT EXISTS sticks_mailbox_check (
    bot_id text NOT NULL,
    user_id text NOT NULL,
    app text NOT NULL DEFAULT 'gmail',
    state text NOT NULL,
    inbox_routine text,
    replies_routine text,
    run_id text,
    message_id text,
    answered_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (bot_id, user_id, app)
  );
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'sticks_mailbox_check' AND column_name = 'app') THEN
    ALTER TABLE sticks_mailbox_check ADD COLUMN app text NOT NULL DEFAULT 'gmail';
    ALTER TABLE sticks_mailbox_check DROP CONSTRAINT IF EXISTS sticks_mailbox_check_pkey;
    ALTER TABLE sticks_mailbox_check ADD PRIMARY KEY (bot_id, user_id, app);
  END IF;
END $$`;
