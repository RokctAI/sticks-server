// Which run a run came from, where the engine's own rows do not say (agent queue item 862). asker.ts follows it back to
// find who asked. Two kinds of run start without a person, yet carry the person's id:
// - a ticket on the team board wakes the Stick it is given to. The row holds the run that wrote the ticket, or null when
//   a person wrote it (patch 0100). A ticket's run with no row is nobody's: better no mail than mail nobody asked for.
// - keep-going pushes a Stick on that has work left, and one that waited for credits goes on. The row holds the run it
//   goes on from: always the first one of the row of pushes, so a long job is not lost on the way back.
// And one kind starts a Stick on nobody's wish: a board that sits, a question from another business, a letter Pulsar asks
// for (tender-ask-store.ts startStick). The row says so, and so does that of every push after it.
// Before this, a morning brief that left a ticket or a to-do behind was followed by a run that opened its person's mail
// as if they had asked, for a chief of staff that person hired.
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

export const RUN_FROM_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_run_from (
  run_id text PRIMARY KEY,
  from_run_id text
)`;

/** In place of a run: the engine started this one by itself, and no person asked for it (agent queue item 1154). */
export const BY_ITSELF = "nobody-asked";
/** $1 the new run. Goes in the same transaction as it. */
export const BY_ITSELF_SQL = `INSERT INTO sticks_run_from (run_id, from_run_id) VALUES ($1, '${BY_ITSELF}') ON CONFLICT (run_id) DO NOTHING`;

/** $1 the new run, $2 the run it goes on from. Goes in the same transaction as the new run. */
export const KEEP_PUSH_SQL = `INSERT INTO sticks_run_from (run_id, from_run_id)
  SELECT $1::text, COALESCE((SELECT f.from_run_id FROM sticks_run_from f JOIN runs r ON r.id = f.run_id WHERE f.run_id = $2::text AND r.trigger = 'follow_up'), $2::text)
  ON CONFLICT (run_id) DO NOTHING`;

/** The table, and the rows of runs that are gone taken out. */
export async function startRunFrom(query: SqlQuery): Promise<void> {
  await ensureTable(query, RUN_FROM_TABLE_SQL);
  await query(`DELETE FROM sticks_run_from f WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = f.run_id)`, []);
}

/** A ticket's run and the run that wrote the ticket. No writer: a person wrote it. */
export async function keepTicketRun(query: SqlQuery, runId: string, writtenByRunId?: string): Promise<void> {
  await query(`INSERT INTO sticks_run_from (run_id, from_run_id) VALUES ($1, $2) ON CONFLICT (run_id) DO NOTHING`, [runId, writtenByRunId ?? null]);
}

/** The run it came from, or BY_ITSELF. null: a person. undefined: not kept. */
export async function startedFrom(query: SqlQuery, runId: string): Promise<string | null | undefined> {
  const rows = (await query(`SELECT from_run_id FROM sticks_run_from WHERE run_id = $1`, [runId])) as Array<{ from_run_id: string | null }>;
  return rows[0]?.from_run_id;
}
