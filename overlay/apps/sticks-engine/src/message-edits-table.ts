// The audit table for corrected replies (correct_last_reply, patched upstream). The runtime login is only a member of
// rakazo_app and cannot create tables in schema public ("permission denied for schema public"), so the engine creates
// the table on boot with the owner login and grants the runtime role what the correction writes: the audit rows.
export const MESSAGE_EDITS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_message_edits (
  message_id text NOT NULL,
  thread_id text NOT NULL,
  bot_id text NOT NULL,
  original_blocks jsonb NOT NULL,
  what_changed text NOT NULL,
  edited_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, edited_at)
)`;

/** Looked at after every run (corrections.ts). */
export const MESSAGE_EDITS_INDEX_SQL = `CREATE INDEX IF NOT EXISTS sticks_message_edits_thread ON sticks_message_edits (thread_id, edited_at)`;

export const MESSAGE_EDITS_GRANT_SQL = `GRANT SELECT, INSERT ON sticks_message_edits TO rakazo_app`;

/** Grants the runtime role on the audit table only when that role exists, so a boot never fails on a cluster without it. */
export async function grantMessageEditsToRuntime(run: (text: string, values?: unknown[]) => Promise<unknown>): Promise<void> {
  const roles = (await run(`SELECT 1 AS n FROM pg_roles WHERE rolname = 'rakazo_app'`)) as unknown[];
  if (roles.length > 0) await run(MESSAGE_EDITS_GRANT_SQL);
}
