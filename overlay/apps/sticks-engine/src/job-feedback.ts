// "How did Naledi do?" (Ray 2026-12-26, agent queue item 1117; his yes: "Yes, with both changes"). After a finished job a
// small card in the Stick's chat asks the person who gave it: Good or Not good.
//
//   Good      sends nothing of the chat. It only counts.
//   Not good  sends Sticks Platforms the chat, so that the mistake can be found, and then takes one line if the person likes.
//   a thumbs-down under a reply opens the same card ("Should we look into it?"). The thumb alone sends nothing.
//
// - Without a tap nothing goes, and nothing here ever looks at a chat for Sticks Platforms by itself.
// - The card comes by itself at most once a week for a person, over all their Sticks, businesses and phones.
// - The owner of a business is asked. The other people there only once the owner has switched that on (off at first).
// - Never about somebody's pay or health, a complaint or discipline (private-details.ts), never by a Stick for HR, and never
//   in a lesson, in the sign-up talk, or to somebody without an account in the business.
// - The chat goes as the person who tapped may read it: it is read with their own session, through the call their app uses.
//   Only its words of the last CHAT_DAYS days, without files, and without keys, passwords, codes, and card, bank and ID numbers.
// - It is kept encrypted for KEEP_DAYS days; then only the counts by role stay. Whoever sent it can take it back until then.
// - Only the platform's owner reads it (Pulsar's stick_feedback.py asks with the engine secret), and each opening is written down.
import { randomUUID } from "node:crypto";

import { pulsarNameFor } from "./asker.js";
import { roleFor, wordsLock } from "./corrections.js";
import {
  askedSql, JOB_FEEDBACK_ASKS_TABLE_SQL, JOB_FEEDBACK_OPENED_TABLE_SQL, JOB_FEEDBACK_STAFF_TABLE_SQL, JOB_FEEDBACK_TABLE_SQL,
} from "./job-feedback-tables.js";
import { LESSON_HOST_SPAWN_PREFIX } from "./lesson-host.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { aboutPrivateMatters, withoutPrivate } from "./private-details.js";
import { ensureTable } from "./pulsar-link.js";
import { ownerName } from "./record-access.js";
import { answerOf, rateReply, REPLY_FEEDBACK_TABLE_SQL } from "./reply-feedback.js";
import { rolesIn } from "./run-examples.js";
import { WORKED } from "./stick-v2.js";
import { isPrivateStick } from "./private-stick-key.js";

export const KEEP_DAYS = 30;
/** How far back "this chat" goes. A Stick's chat never ends by itself, and an older day is of no use for finding a mistake. */
export const CHAT_DAYS = 7;
export const ASK_EVERY_DAYS = 7;
/** A card that was shown and not answered may still stand this long, in the same chat under the same job. */
const STANDS_MS = 24 * 3600_000;
const MOST_MESSAGES = 200;
const MOST_IN_MESSAGE = 8_000;
const MOST_IN_CHAT = 300_000;
const MOST_IN_LINE = 500;
const LISTED = 100;
const DAY_MS = 86_400_000;

export type Person = { userId: string; org: string };
type Message = { seq: number; role: string; createdAt: string; author?: { id: string }; blocks: unknown[] };
/** A page of the Stick's chat, newest last, as the person at the screen may read it. */
export type ReadPage = (before?: number) => Promise<{ messages: Message[]; olderCursor: number | null }>;
export type ChatLine = { who: "person" | "stick" | "other"; at: string; text: string };

export class JobFeedbackError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

async function ensureTables(query: SqlQuery): Promise<void> {
  for (const sql of [JOB_FEEDBACK_TABLE_SQL, JOB_FEEDBACK_ASKS_TABLE_SQL, JOB_FEEDBACK_STAFF_TABLE_SQL, JOB_FEEDBACK_OPENED_TABLE_SQL, REPLY_FEEDBACK_TABLE_SQL]) {
    await ensureTable(query, sql);
  }
}

// ---- what goes along ------------------------------------------------------------------------------------------

type Block = { kind?: string; text?: unknown; steps?: Array<{ label?: unknown; count?: unknown }>; question?: unknown; answerId?: unknown; answer?: unknown; input?: unknown; dismissed?: unknown; options?: Array<{ id?: unknown; label?: unknown }>; actions?: Array<{ id?: unknown; label?: unknown }> };
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** One block as words. A file is "a file", what the Stick did is the tool's plain name, and a card's papers stay behind. */
function blockWords(b: Block): string {
  switch (b?.kind) {
    case "text":
      return str(b.text).replace(/!\[[^\]]*\]\([^)]*\)/g, "[a picture]");
    case "steps":
      return (b.steps ?? []).map((s) => str(s.label)).filter(Boolean).map((l) => `(${l})`).join(" ");
    case "ask": {
      // What was typed into a card for a password or a code is never read, whatever it was.
      const answer = str(b.answer);
      const picked = str(b.actions?.find((a) => a.id === b.answer)?.label) || answer;
      return [`Asked: ${str(b.text)}`, b.dismissed ? "Left open" : answer && b.input !== "secret" ? `Answer: ${picked}` : ""].filter(Boolean).join("\n");
    }
    case "choice": {
      const picked = str(b.options?.find((o) => o.id === b.answerId)?.label);
      return [`Asked: ${str(b.question)}`, picked && `Answer: ${picked}`].filter(Boolean).join("\n");
    }
    case "image":
      return "[a picture]";
    case "file":
      return "[a file]";
    case "chart":
    case "products":
      return "[a table]";
    default:
      return "";
  }
}

/** The messages as lines, with everything private taken out. What woke the Stick by itself (an email, a webhook) is no line. Pure; tested. */
export function chatLines(messages: Message[], userId: string): ChatLine[] {
  const lines: ChatLine[] = [];
  let left = MOST_IN_CHAT;
  for (const m of [...messages].reverse()) {
    const blocks = (Array.isArray(m.blocks) ? m.blocks : []) as Block[];
    if ((m.role !== "user" && m.role !== "bot") || blocks.some((b) => b?.kind === "delivery")) continue;
    // Taken out before it is cut, so that no half of a number is left at the end.
    const text = withoutPrivate(blocks.map(blockWords).filter(Boolean).join("\n").slice(0, 4 * MOST_IN_MESSAGE)).slice(0, MOST_IN_MESSAGE);
    if (!text) continue;
    left -= text.length;
    if (left < 0 || lines.length === MOST_MESSAGES) break;
    lines.unshift({ who: m.role === "bot" ? "stick" : !m.author || m.author.id === userId ? "person" : "other", at: m.createdAt, text });
  }
  return lines;
}

/** The chat up to this message, as far back as CHAT_DAYS. */
async function readChat(read: ReadPage, upTo: number): Promise<Message[]> {
  const found: Message[] = [];
  let before: number | null | undefined = upTo + 1;
  let since: number | undefined;
  while (before != null && found.length < MOST_MESSAGES) {
    const page = await read(before);
    if (!page.messages.length) break;
    since ??= new Date(page.messages.at(-1)!.createdAt).getTime() - CHAT_DAYS * DAY_MS;
    const recent = page.messages.filter((m) => new Date(m.createdAt).getTime() >= since!);
    found.unshift(...recent);
    if (recent.length < page.messages.length) break;
    before = page.olderCursor;
  }
  return found.slice(-MOST_MESSAGES);
}

const wordsOf = (messages: Message[]) => messages.map((m) => (m.blocks as Block[]).map(blockWords).join("\n")).join("\n");

// ---- who is asked, and when ------------------------------------------------------------------------------------

export type JobAsk = { stick: string; message: string; person: Person; read: ReadPage };
type Job = { seq: number; role: string; chat: Message[] };

/** The job under a message, when this person may be asked about it at all; undefined when they may not. */
async function jobOf(query: SqlQuery, a: JobAsk, thumb: boolean): Promise<Job | undefined> {
  const [m] = (await query(
    `SELECT m.seq, m.role, b.instructions, b."spawnKey", b."parentBotId", s."organizationId" AS org,
            (r.status = 'completed' AND r.trigger IN ('user', 'follow_up') AND r."userId" = $3 AND ${WORKED}) AS job
       FROM messages m JOIN threads t ON t.id = m."threadId" JOIN bots b ON b.id = t."botId" JOIN spaces s ON s.id = b."spaceId"
       LEFT JOIN runs r ON r.id = m."runId"
      WHERE m.id = $1 AND b.id = $2 AND b."archivedAt" IS NULL`,
    [a.message, a.stick, a.person.userId],
  )) as Array<{ seq: number; role: string; instructions: string | null; spawnKey: string | null; org: string; job: boolean | null }>;
  if (!m || m.role !== "bot" || (!thumb && m.job !== true)) return undefined;
  if (m.spawnKey?.startsWith(ONBOARDING_SPAWN_KEY) || m.spawnKey?.startsWith(LESSON_HOST_SPAWN_PREFIX) || isPrivateStick(m.spawnKey)) return undefined;
  if (rolesIn(m.instructions).some((r) => /^HR\b/i.test(r))) return undefined;
  // Somebody Pulsar knows, in this Stick's own business: no visitor, pupil or stand-in.
  if (!(await pulsarNameFor(query, a.stick, a.person.userId))) return undefined;
  if (!(await ownerName(query, m.org, a.person.userId)) && !(await staffAsked(query, m.org))) return undefined;
  const chat = await readChat(a.read, m.seq);
  if (!chat.length || aboutPrivateMatters(wordsOf(chat))) return undefined;
  return { seq: m.seq, role: roleFor(m), chat };
}

/** The person's thumb on this answer. */
async function voteOn(query: SqlQuery, message: string): Promise<number | undefined> {
  const at = await answerOf(query, message);
  const [v] = at ? ((await query(`SELECT vote FROM sticks_reply_feedback WHERE event_id = $1`, [at.eventId])) as Array<{ vote: number }>) : [];
  return v && Number(v.vote);
}

/** One name for a person in all their businesses. */
const personKey = async (query: SqlQuery, a: JobAsk) => (await pulsarNameFor(query, a.stick, a.person.userId))?.toLowerCase() ?? a.person.userId;

/**
 * Whether the card may stand under this message now. By itself it takes the person's turn of the week, once; opened by a
 * thumbs-down it takes none.
 */
export async function mayAsk(query: SqlQuery, a: JobAsk, thumb: boolean, now: Date = new Date()): Promise<boolean> {
  await ensureTables(query);
  const person = await personKey(query, a);
  if (!thumb) {
    // The cheap look first: most of the time it isn't their week, and then the chat isn't read at all.
    const [last] = (await query(`SELECT message_id, shown_at, answered_at FROM sticks_job_feedback_asks WHERE person = $1`, [person])) as Array<{ message_id: string; shown_at: Date; answered_at: Date | null }>;
    if (last && now.getTime() - new Date(last.shown_at).getTime() < ASK_EVERY_DAYS * DAY_MS) {
      return last.message_id === a.message && !last.answered_at && now.getTime() - new Date(last.shown_at).getTime() < STANDS_MS;
    }
    if ((await voteOn(query, a.message)) !== undefined) return false;
  }
  if (!(await jobOf(query, a, thumb))) return false;
  if (thumb) return !((await query(`SELECT 1 FROM sticks_job_feedback WHERE user_id = $1 AND message_id = $2`, [a.person.userId, a.message])) as unknown[]).length;
  const taken = (await query(
    `INSERT INTO sticks_job_feedback_asks (person, message_id, shown_at) VALUES ($1, $2, $3)
     ON CONFLICT (person) DO UPDATE SET message_id = EXCLUDED.message_id, shown_at = EXCLUDED.shown_at, answered_at = NULL
       WHERE sticks_job_feedback_asks.shown_at <= $4 RETURNING 1`,
    [person, a.message, now, new Date(now.getTime() - ASK_EVERY_DAYS * DAY_MS)],
  )) as unknown[];
  return taken.length > 0;
}

// ---- the answer ------------------------------------------------------------------------------------------------

export type Answer = "good" | "not_good" | "send" | "closed";
export const ANSWERS: readonly string[] = ["good", "not_good", "send", "closed"];
/** `id`: what was sent, to add a line to or take back. Null when no chat went. */
export type Answered = { id: string | null; until: string | null };

/** The card on the screen was answered in the same statement as `insert`, so a second tap, here or on another phone, does nothing. */
const ONCE = `WITH card AS (UPDATE sticks_job_feedback_asks SET answered_at = $1 WHERE person = $2 AND message_id = $3 AND answered_at IS NULL RETURNING 1)`;

export async function answerJob(query: SqlQuery, secret: string, a: JobAsk, answer: Answer, now: Date = new Date()): Promise<Answered> {
  await ensureTables(query);
  const person = await personKey(query, a);
  const nothing: Answered = { id: null, until: null };
  if (answer === "closed") {
    await query(`UPDATE sticks_job_feedback_asks SET answered_at = $1 WHERE person = $2 AND message_id = $3 AND answered_at IS NULL`, [now, person, a.message]);
    return nothing;
  }
  const gone = () => new JobFeedbackError("this card is not there any more", 409);
  const id = randomUUID();
  if (answer === "good") {
    const [stick] = (await query(`SELECT instructions, "spawnKey" FROM bots WHERE id = $1`, [a.stick])) as Array<{ instructions: string | null; spawnKey: string | null }>;
    const done = (await query(
      `${ONCE} INSERT INTO sticks_job_feedback (id, at, role, good) SELECT $4, $1, $5, true FROM card RETURNING 1`,
      [now, person, a.message, id, roleFor(stick)],
    )) as unknown[];
    if (!done.length) throw gone();
    await rateReply(query, { message_id: a.message, vote: 1 });
    return nothing;
  }
  const thumb = answer === "send";
  if (thumb && (await voteOn(query, a.message)) !== -1) throw gone();
  const job = await jobOf(query, a, thumb);
  if (!job) throw gone();
  const chat = wordsLock(secret, "sticks job feedback", 2 * MOST_IN_CHAT).lock(JSON.stringify(chatLines(job.chat, a.person.userId)));
  const row = [id, job.role, a.stick, a.person.userId, chat];
  const done = (await (thumb
    ? query(
        `INSERT INTO sticks_job_feedback (id, at, role, good, bot_id, user_id, message_id, chat) VALUES ($1, $6, $2, false, $3, $4, $7, $5)
         ON CONFLICT (user_id, message_id) DO NOTHING RETURNING 1`,
        [...row, now, a.message],
      )
    : query(
        `${ONCE} INSERT INTO sticks_job_feedback (id, at, role, good, bot_id, user_id, message_id, chat) SELECT $4, $1, $5, false, $6, $7, $3, $8 FROM card
         ON CONFLICT (user_id, message_id) DO NOTHING RETURNING 1`,
        [now, person, a.message, ...row],
      ))) as unknown[];
  if (!done.length) throw gone();
  if (!thumb) await rateReply(query, { message_id: a.message, vote: -1 });
  return { id, until: new Date(now.getTime() + KEEP_DAYS * DAY_MS).toISOString() };
}

/** The optional line under a chat this person sent. */
export async function addLine(query: SqlQuery, secret: string, userId: string, id: unknown, line: unknown): Promise<void> {
  const words = withoutPrivate(str(line)).slice(0, MOST_IN_LINE);
  if (typeof id !== "string" || !words) throw new JobFeedbackError("a line is required", 400);
  await ensureTables(query);
  const done = (await query(`UPDATE sticks_job_feedback SET line = $3 WHERE id = $1 AND user_id = $2 AND chat IS NOT NULL RETURNING 1`, [
    id, userId, wordsLock(secret, "sticks job feedback", 2 * MOST_IN_CHAT).lock(words),
  ])) as unknown[];
  if (!done.length) throw new JobFeedbackError("not there any more", 404);
}

const EMPTY = `chat = NULL, line = NULL, bot_id = NULL, user_id = NULL, message_id = NULL`;

/** Whoever sent a chat takes it back: it is erased at once, and only the count stays. */
export async function takeBack(query: SqlQuery, userId: string, id: unknown): Promise<void> {
  await ensureTables(query);
  const done = typeof id === "string" ? ((await query(`UPDATE sticks_job_feedback SET ${EMPTY} WHERE id = $1 AND user_id = $2 RETURNING 1`, [id, userId])) as unknown[]) : [];
  if (!done.length) throw new JobFeedbackError("not there any more", 404);
}

/** Erases everything older than KEEP_DAYS but the counts. One statement: whatever stops it halfway, the next look does the rest. */
export async function eraseOldChats(query: SqlQuery, now: Date = new Date()): Promise<void> {
  await ensureTables(query);
  await query(`UPDATE sticks_job_feedback SET ${EMPTY} WHERE user_id IS NOT NULL AND at <= $1`, [new Date(now.getTime() - KEEP_DAYS * DAY_MS)]);
}

/** A deleted account takes along what it sent, and when it was last asked. */
export async function forgetSender(query: SqlQuery, userId: string): Promise<void> {
  await ensureTables(query);
  await query(`UPDATE sticks_job_feedback SET ${EMPTY} WHERE user_id = $1`, [userId]);
  await query(`DELETE FROM sticks_job_feedback_asks WHERE ${askedSql("u.id = $1")}`, [userId]);
}

// ---- the owner's switch ----------------------------------------------------------------------------------------

export async function staffAsked(query: SqlQuery, org: string): Promise<boolean> {
  await ensureTables(query);
  const [r] = (await query(`SELECT staff FROM sticks_job_feedback_staff WHERE org_id = $1`, [org])) as Array<{ staff: boolean }>;
  return r?.staff === true;
}

/** Undefined for anybody but an owner of the business. */
export async function staffSwitch(query: SqlQuery, who: Person, on?: boolean, now: Date = new Date()): Promise<{ on: boolean } | undefined> {
  const owner = await ownerName(query, who.org, who.userId);
  if (!owner) return undefined;
  if (on === undefined) return { on: await staffAsked(query, who.org) };
  await ensureTables(query);
  await query(
    `INSERT INTO sticks_job_feedback_staff (org_id, staff, set_by, set_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id) DO UPDATE SET staff = EXCLUDED.staff, set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at`,
    [who.org, on, owner, now],
  );
  return { on };
}

// ---- what the platform's owner reads ---------------------------------------------------------------------------

export type FeedbackRow = { id: string; role: string; at: string; until: string; line: string; opened: boolean };
export type FeedbackBoard = { days: number; good: number; not_good: number; unread: number; rows: FeedbackRow[] };

const until = (at: Date | string) => new Date(new Date(at).getTime() + KEEP_DAYS * DAY_MS).toISOString();

/** The week's counts, and the chats that are still kept, newest first. No name of a person or a business. */
export async function feedbackBoard(query: SqlQuery, secret: string, days: number, now: Date = new Date()): Promise<FeedbackBoard> {
  await eraseOldChats(query, now);
  const { open } = wordsLock(secret, "sticks job feedback", 2 * MOST_IN_CHAT);
  const [n] = (await query(
    `SELECT count(*) FILTER (WHERE good AND at > $1)::int AS good, count(*) FILTER (WHERE NOT good AND at > $1)::int AS bad,
            count(*) FILTER (WHERE chat IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sticks_job_feedback_opened o WHERE o.feedback_id = f.id))::int AS unread
       FROM sticks_job_feedback f`,
    [new Date(now.getTime() - days * DAY_MS)],
  )) as Array<{ good: number; bad: number; unread: number }>;
  const rows = (await query(
    `SELECT id, role, at, line, EXISTS (SELECT 1 FROM sticks_job_feedback_opened o WHERE o.feedback_id = f.id) AS opened
       FROM sticks_job_feedback f WHERE chat IS NOT NULL ORDER BY at DESC LIMIT ${LISTED}`,
  )) as Array<{ id: string; role: string; at: Date | string; line: string | null; opened: boolean }>;
  return {
    days, good: n?.good ?? 0, not_good: n?.bad ?? 0, unread: n?.unread ?? 0,
    rows: rows.map((r) => ({ id: r.id, role: r.role, at: new Date(r.at).toISOString(), until: until(r.at), line: (r.line && open(r.line)) || "", opened: r.opened })),
  };
}

/** One chat that was sent, and a note of who opened it. Undefined when it is not there any more. */
export async function openChat(query: SqlQuery, secret: string, id: unknown, by: string, now: Date = new Date()): Promise<(FeedbackRow & { messages: ChatLine[] }) | undefined> {
  await eraseOldChats(query, now);
  if (typeof id !== "string") return undefined;
  const { open } = wordsLock(secret, "sticks job feedback", 2 * MOST_IN_CHAT);
  const [r] = (await query(`SELECT id, role, at, line, chat FROM sticks_job_feedback WHERE id = $1 AND chat IS NOT NULL`, [id])) as Array<{ id: string; role: string; at: Date | string; line: string | null; chat: string }>;
  const words = r && open(r.chat);
  if (!r || words === undefined) return undefined;
  await query(`INSERT INTO sticks_job_feedback_opened (feedback_id, by_person, at) VALUES ($1, $2, $3)`, [id, by, now]);
  return { id: r.id, role: r.role, at: new Date(r.at).toISOString(), until: until(r.at), line: (r.line && open(r.line)) || "", opened: true, messages: JSON.parse(words) as ChatLine[] };
}
