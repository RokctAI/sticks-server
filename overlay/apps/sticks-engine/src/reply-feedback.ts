// Thumbs up/down on a Stick's reply (Ray, 2026-12-06). The app posts POST /internal/reply-feedback
// {message_id, vote: 1|-1, reason?, language?}. Kept per Stick and per language so it can feed the role evals:
// GET /internal/reply-feedback/summary gives counts per Stick, language and reason. One vote per reply; the
// latest wins. Keyed on upstream's events.id, like wrong-marks. The app names the message it shows, which has an id of its
// own, so answerOf finds the event that brought it (until 2026-12-26 every thumb from the app was answered "no such message").
import type { SqlQuery } from "./plugin-draft-store.js";

export const REASONS = new Set(["wrong", "translation", "too_long", "other"]);

export const REPLY_FEEDBACK_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_reply_feedback (
  event_id text PRIMARY KEY,
  thread_id text NOT NULL,
  bot_id text NOT NULL,
  vote smallint NOT NULL,
  reason text,
  language text NOT NULL DEFAULT 'en',
  created_at timestamptz NOT NULL DEFAULT now()
)`;

export class ReplyFeedbackError extends Error {
  constructor(message: string, readonly status: 400 | 404) {
    super(message);
  }
}

export type Feedback = { messageId: string; eventId: string; stickId: string; vote: 1 | -1; reason: string | null; language: string };

export type AnswerRef = { eventId: string; threadId: string; botId: string };

/** The answer in a chat behind an id: its message's, as the app names it, or its event's. */
export async function answerOf(query: SqlQuery, id: string): Promise<AnswerRef | undefined> {
  const rows = (await query(
    `SELECT e.id, e."threadId", t."botId" FROM events e JOIN threads t ON t.id = e."threadId"
      WHERE e.id = $1 OR (e."threadId" = (SELECT m."threadId" FROM messages m WHERE m.id = $1) AND e.payload->>'messageId' = $1)
      ORDER BY e.seq LIMIT 1`,
    [id],
  )) as Array<{ id: string; threadId: string; botId: string }>;
  return rows[0] && { eventId: rows[0].id, threadId: rows[0].threadId, botId: rows[0].botId };
}

/** A language tag as the Stick wrote it on its English block (e.g. "ve", "af"); English when absent. */
export function cleanLanguage(v: unknown): string {
  return typeof v === "string" && /^[a-z]{2,3}(-[A-Za-z]{2})?$/.test(v) ? v.toLowerCase() : "en";
}

export async function rateReply(query: SqlQuery, body: { message_id?: unknown; vote?: unknown; reason?: unknown; language?: unknown }): Promise<Feedback> {
  const messageId = body.message_id;
  if (typeof messageId !== "string" || !messageId) throw new ReplyFeedbackError("message_id is required", 400);
  if (body.vote !== 1 && body.vote !== -1) throw new ReplyFeedbackError("vote must be 1 or -1", 400);
  const vote = body.vote;
  let reason: string | null = null;
  if (vote === -1 && body.reason != null) {
    if (typeof body.reason !== "string" || !REASONS.has(body.reason)) throw new ReplyFeedbackError("unknown reason", 400);
    reason = body.reason;
  }
  const language = cleanLanguage(body.language);
  const answer = await answerOf(query, messageId);
  if (!answer) throw new ReplyFeedbackError("no such message", 404);
  await query(REPLY_FEEDBACK_TABLE_SQL, []);
  await query(
    `INSERT INTO sticks_reply_feedback (event_id, thread_id, bot_id, vote, reason, language) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (event_id) DO UPDATE SET vote = EXCLUDED.vote, reason = EXCLUDED.reason, language = EXCLUDED.language, created_at = now()`,
    [answer.eventId, answer.threadId, answer.botId, vote, reason, language],
  );
  return { messageId, eventId: answer.eventId, stickId: answer.botId, vote, reason, language };
}

export type FeedbackRow = { stickId: string; language: string; up: number; down: number; reasons: Record<string, number> };

/**
 * Counts per Stick and language, with thumbs-down reasons, for the role evals. With an organization, only that
 * organization's Sticks are counted; without one (the engine secret) every Stick is.
 */
export async function feedbackSummary(query: SqlQuery, org?: string): Promise<FeedbackRow[]> {
  await query(REPLY_FEEDBACK_TABLE_SQL, []);
  const rows = (await query(
    `SELECT f.bot_id, f.language, f.vote, coalesce(f.reason, '') AS reason, count(*) AS n FROM sticks_reply_feedback f
     WHERE ($1::text IS NULL OR f.bot_id IN (SELECT b.id FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE s."organizationId" = $1))
     GROUP BY f.bot_id, f.language, f.vote, reason ORDER BY f.bot_id, f.language`,
    [org ?? null],
  )) as Array<{ bot_id: string; language: string; vote: number | string; reason: string; n: number | string }>;
  const out = new Map<string, FeedbackRow>();
  for (const r of rows) {
    const key = `${r.bot_id}\u0000${r.language}`;
    const row = out.get(key) ?? { stickId: r.bot_id, language: r.language, up: 0, down: 0, reasons: {} };
    const n = Number(r.n);
    if (Number(r.vote) > 0) row.up += n;
    else {
      row.down += n;
      if (r.reason) row.reasons[r.reason] = (row.reasons[r.reason] ?? 0) + n;
    }
    out.set(key, row);
  }
  return [...out.values()];
}
