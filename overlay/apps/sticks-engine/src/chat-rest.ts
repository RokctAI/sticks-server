// What the engine writes down beside a chat goes with it (agent queue item 1098 (c); the privacy policy on usesticks.com
// says that people can delete their chats themselves). "Clear chat", deleting a Stick or an account and a space's own limit
// on old messages take the messages. These tables of ours held on to words of them: the first words of a corrected reply
// (still encrypted), the record on a card, the goal of a chat, a letter on a card, what a Stick noticed or proposed, a
// lesson somebody taught it and the question of a code job.
//
// Chats go in many ways, so nothing is hung on each (as in chat-memory-forget.ts, which does the same for what a business's
// Pulsar keeps): a pass every 15 minutes looks which rows have lost their message, chat or Stick. Two kinds are left:
//   - tables that keep only ids and counts, or that something still counts by;
//   - a chat that a person sent to Sticks Platforms with "Not good" (job-feedback.ts), which has its own 30 days.
//
// Rows written before the first start with this file are left as they are: Ray decides about what is stored already
// (STICKS_CHAT_REST=all takes them too, STICKS_CHAT_REST=off stops the pass).
import type { SqlQuery } from "./plugin-draft-store.js";

export const REST_EVERY_MS = 15 * 60_000;

export const CHAT_REST_START_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_chat_rest_start (
  one boolean PRIMARY KEY DEFAULT true CHECK (one),
  since timestamptz NOT NULL DEFAULT now()
)`;

export type RestMode = "new" | "all" | "off";
export function restMode(env: NodeJS.ProcessEnv): RestMode {
  const v = env.STICKS_CHAT_REST?.trim().toLowerCase();
  return v === "all" || v === "off" ? v : "new";
}

const noMessage = (id: string) => `NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = ${id})`;
const noThread = (id: string) => `NOT EXISTS (SELECT 1 FROM threads h WHERE h.id = ${id})`;
const noStick = `NOT EXISTS (SELECT 1 FROM bots b WHERE b.id = x.bot_id)`;
/** The chat was cleared after `at`. Upstream's own times are UTC with no zone. */
const clearedSince = (thread: string, at: string) =>
  `EXISTS (SELECT 1 FROM events e WHERE e."threadId" = ${thread} AND e.type = 'thread.cleared' AND e."createdAt" AT TIME ZONE 'UTC' > ${at})`;

/** One table: when its row was written, when it is left over, and what is emptied instead when the row itself still counts. */
export const REST: ReadonlyArray<{ table: string; at: string; gone: string; empty?: string }> = [
  // The row stays: how often a Stick corrects itself in a day is counted by it (correction-limit.ts).
  { table: "sticks_message_edits", at: "edited_at", gone: `(x.original_blocks <> '[]'::jsonb OR x.what_changed <> '') AND ${noMessage("x.message_id")}`, empty: `original_blocks = '[]'::jsonb, what_changed = ''` },
  { table: "sticks_goals", at: "updated_at", gone: `${noThread("x.thread_id")} OR ${clearedSince("x.thread_id", "x.updated_at")}` },
  // A day later: a Stick may still be at work on what was allowed.
  {
    table: "sticks_record_requests", at: "created_at",
    gone: `x.created_at < now() - interval '1 day' AND (${noThread("x.thread_id")} OR (x.message_id IS NOT NULL AND ${noMessage("x.message_id")}) OR ${clearedSince("x.thread_id", "x.created_at")})`,
  },
  { table: "sticks_wake_cards", at: "created_at", gone: `x.created_at < now() - interval '1 day' AND ${noMessage("x.message_id")}` },
  { table: "sticks_noticed", at: "created_at", gone: noStick },
  { table: "sticks_instruction_offers", at: "created_at", gone: noStick },
  { table: "sticks_teach_lessons", at: "received_at", gone: noStick },
  { table: "sticks_code_jobs", at: "created_at", gone: noStick },
  { table: "sticks_room_jobs", at: "created_at", gone: noStick },
];

/** One pass over all businesses. Answers how many rows went or were emptied, per table. */
export async function forgetChatRest(query: SqlQuery, mode: RestMode): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  if (mode === "off") return out;
  await query(CHAT_REST_START_TABLE_SQL, []);
  await query(`INSERT INTO sticks_chat_rest_start (one) VALUES (true) ON CONFLICT (one) DO NOTHING`, []);
  const here = new Set(
    ((await query(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ANY($1)`, [REST.map((r) => r.table)])) as Array<{ table_name: string }>).map((r) => r.table_name),
  );
  const since = mode === "all" ? "" : ` AND x.%at >= (SELECT since FROM sticks_chat_rest_start)`;
  for (const { table, at, gone, empty } of REST) {
    if (!here.has(table)) continue; // made with its first row
    const where = `(${gone})${since.replace("%at", at)}`;
    const rows = (await query(empty ? `UPDATE ${table} x SET ${empty} WHERE ${where} RETURNING 1` : `DELETE FROM ${table} x WHERE ${where} RETURNING 1`, [])) as unknown[];
    if (rows.length) out[table] = rows.length;
  }
  return out;
}
