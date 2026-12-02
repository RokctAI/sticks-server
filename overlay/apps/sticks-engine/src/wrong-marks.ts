// Calm replies step 2 (docs/upset-owner-plan.md slice 3). The app's "That was wrong" pill marks one Stick answer
// wrong. We count marks per Stick (all chats) and per chat; after HANDOFF_AT marks in one chat the app offers
// "Try another Stick" or "Ask a person". Counts live here, not in the app. Keyed on upstream's events.id.
import type { SqlQuery } from "./plugin-draft-store.js";

export const HANDOFF_AT = 3;

export const WRONG_MARKS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_wrong_marks (
  event_id text PRIMARY KEY,
  thread_id text NOT NULL,
  bot_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

export class WrongMarkError extends Error {
  constructor(message: string, readonly status: 400 | 404) {
    super(message);
  }
}

export type Handoff = { threadId: string; stickId: string | null; wrongInChat: number; wrongForStick: number; offer: boolean };

/** Marks a Stick answer wrong. The same answer twice counts once. Returns the chat's hand-off state. */
export async function markWrong(query: SqlQuery, messageId: unknown): Promise<Handoff> {
  if (typeof messageId !== "string" || !messageId) throw new WrongMarkError("message_id is required", 400);
  const ev = (await query(
    `SELECT e."threadId", t."botId" FROM events e JOIN threads t ON t.id = e."threadId" WHERE e.id = $1`,
    [messageId],
  )) as Array<{ threadId: string; botId: string }>;
  if (!ev[0]) throw new WrongMarkError("no such message", 404);
  await query(WRONG_MARKS_TABLE_SQL, []);
  await query(`INSERT INTO sticks_wrong_marks (event_id, thread_id, bot_id) VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING`, [
    messageId,
    ev[0].threadId,
    ev[0].botId,
  ]);
  return handoff(query, ev[0].threadId);
}

/** The chat's wrong count, the Stick's wrong count, and whether the app should offer a hand-off. */
export async function handoff(query: SqlQuery, threadId: string): Promise<Handoff> {
  await query(WRONG_MARKS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT t."botId" AS bot_id,
       (SELECT count(*) FROM sticks_wrong_marks w WHERE w.thread_id = t.id) AS in_chat,
       (SELECT count(*) FROM sticks_wrong_marks w WHERE w.bot_id = t."botId") AS for_stick
     FROM threads t WHERE t.id = $1`,
    [threadId],
  )) as Array<{ bot_id: string; in_chat: number | string; for_stick: number | string }>;
  const r = rows[0];
  const wrongInChat = Number(r?.in_chat ?? 0);
  return { threadId, stickId: r?.bot_id ?? null, wrongInChat, wrongForStick: Number(r?.for_stick ?? 0), offer: wrongInChat >= HANDOFF_AT };
}
