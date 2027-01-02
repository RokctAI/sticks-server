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
// - The chat says which skills its Stick went by and which model answered (Ray 2027-01-02: "a chat need to let us know which skill
//   was used"), so that the same fault can be compared over Sticks. A skill that the business wrote goes by its name alone.
// - Whoever sent it can ask for Instant support with it (stick-help.ts), which puts that one Stick right.
// - Only the platform's owner reads it (Pulsar's stick_feedback.py asks with the engine secret), and each opening is written down.
import { randomUUID } from "node:crypto";

import { pulsarNameFor } from "./asker.js";
import { roleFor, wordsLock } from "./corrections.js";
import {
  askedSql, JOB_FEEDBACK_ASKS_TABLE_SQL, JOB_FEEDBACK_HELP_SQL, JOB_FEEDBACK_OPENED_TABLE_SQL, JOB_FEEDBACK_STAFF_TABLE_SQL, JOB_FEEDBACK_TABLE_SQL,
} from "./job-feedback-tables.js";
import { LESSON_HOST_SPAWN_PREFIX } from "./lesson-host.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { aboutPrivateMatters, withoutPrivate } from "./private-details.js";
import { ensureTable } from "./pulsar-link.js";
import { ownerName } from "./record-access.js";
import { answerOf, rateReply, REPLY_FEEDBACK_TABLE_SQL } from "./reply-feedback.js";
import { usedSkill } from "./platform-skills.js";
import { MICROS_PER_CREDIT } from "./pulsar-credits.js";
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
/** What a sent chat and its line are locked with. */
export const CHAT_LOCK = "sticks job feedback";
export const MOST_LOCKED = 2 * MOST_IN_CHAT;
const MOST_SKILLS = 5;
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

export async function ensureTables(query: SqlQuery): Promise<void> {
  for (const sql of [JOB_FEEDBACK_TABLE_SQL, JOB_FEEDBACK_HELP_SQL, JOB_FEEDBACK_ASKS_TABLE_SQL, JOB_FEEDBACK_STAFF_TABLE_SQL, JOB_FEEDBACK_OPENED_TABLE_SQL, REPLY_FEEDBACK_TABLE_SQL]) {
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
type Job = { seq: number; role: string; chat: Message[]; runId: string | null; thread: string };

/** A skill that a Stick went by. `from`: one of ours with its version, one that came with the engine, or the business's own. */
export type UsedSkill = { name: string; version: string; from: "sticks" | "engine" | "business"; key?: string };

/**
 * What this answer went by: the skills its run read, or, when it read none, the last ones read in this chat in the days that go
 * along, because a Stick still has those before it. And the model that wrote the answer.
 */
async function wentBy(query: SqlQuery, job: Job, now: Date): Promise<{ skills: UsedSkill[]; model: string | null }> {
  const read = async (where: string, values: unknown[]) =>
    (await query(`SELECT skill, max(version) AS version FROM sticks_skill_uses WHERE ${where} GROUP BY skill ORDER BY max(used_at) DESC LIMIT ${MOST_SKILLS}`, values)) as Array<{ skill: string; version: string }>;
  const [there] = (await query(`SELECT to_regclass('sticks_skill_uses') IS NOT NULL AS ok`, [])) as Array<{ ok: boolean }>;
  let rows = there?.ok && job.runId ? await read(`run_id = $1`, [job.runId]) : [];
  if (!rows.length && there?.ok) {
    const [at] = (await query(`SELECT "createdAt" AS at FROM messages WHERE "threadId" = $1 AND seq = $2`, [job.thread, job.seq])) as Array<{ at: Date }>;
    const until = at ? new Date(at.at) : now;
    rows = await read(`thread_id = $1 AND used_at > $2 AND used_at <= $3`, [job.thread, new Date(until.getTime() - CHAT_DAYS * DAY_MS), until]);
  }
  const [m] = job.runId
    ? ((await query(
        `SELECT COALESCE((SELECT u.model FROM usage_records u WHERE u."runId" = r.id AND u."operationKind" = 'answer' ORDER BY u."createdAt" DESC LIMIT 1), r."modelId") AS model FROM runs r WHERE r.id = $1`,
        [job.runId],
      )) as Array<{ model: string | null }>)
    : [];
  return { skills: rows.map((r) => usedSkill(r.skill, r.version)), model: m?.model?.replace(/^.*\//, "") ?? null };
}

/** The job under a message, when this person may be asked about it at all; undefined when they may not. */
async function jobOf(query: SqlQuery, a: JobAsk, thumb: boolean): Promise<Job | undefined> {
  const [m] = (await query(
    `SELECT m.seq, m.role, m."runId", m."threadId", b.instructions, b."spawnKey", b."parentBotId", s."organizationId" AS org,
            (r.status = 'completed' AND r.trigger IN ('user', 'follow_up') AND r."userId" = $3 AND ${WORKED}) AS job
       FROM messages m JOIN threads t ON t.id = m."threadId" JOIN bots b ON b.id = t."botId" JOIN spaces s ON s.id = b."spaceId"
       LEFT JOIN runs r ON r.id = m."runId"
      WHERE m.id = $1 AND b.id = $2 AND b."archivedAt" IS NULL`,
    [a.message, a.stick, a.person.userId],
  )) as Array<{ seq: number; role: string; runId: string | null; threadId: string; instructions: string | null; spawnKey: string | null; org: string; job: boolean | null }>;
  if (!m || m.role !== "bot" || (!thumb && m.job !== true)) return undefined;
  if (m.spawnKey?.startsWith(ONBOARDING_SPAWN_KEY) || m.spawnKey?.startsWith(LESSON_HOST_SPAWN_PREFIX) || isPrivateStick(m.spawnKey)) return undefined;
  if (rolesIn(m.instructions).some((r) => /^HR\b/i.test(r))) return undefined;
  // Somebody Pulsar knows, in this Stick's own business: no visitor, pupil or stand-in.
  if (!(await pulsarNameFor(query, a.stick, a.person.userId))) return undefined;
  if (!(await ownerName(query, m.org, a.person.userId)) && !(await staffAsked(query, m.org))) return undefined;
  const chat = await readChat(a.read, m.seq);
  if (!chat.length || aboutPrivateMatters(wordsOf(chat))) return undefined;
  return { seq: m.seq, role: roleFor(m), chat, runId: m.runId, thread: m.threadId };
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
  const chat = wordsLock(secret, CHAT_LOCK, MOST_LOCKED).lock(JSON.stringify(chatLines(job.chat, a.person.userId)));
  const by = await wentBy(query, job, now);
  const row = [id, job.role, a.stick, a.person.userId, chat, JSON.stringify(by.skills), by.model];
  const done = (await (thumb
    ? query(
        `INSERT INTO sticks_job_feedback (id, at, role, good, bot_id, user_id, message_id, chat, skills, model) VALUES ($1, $8, $2, false, $3, $4, $9, $5, $6::jsonb, $7)
         ON CONFLICT (user_id, message_id) DO NOTHING RETURNING 1`,
        [...row, now, a.message],
      )
    : query(
        `${ONCE} INSERT INTO sticks_job_feedback (id, at, role, good, bot_id, user_id, message_id, chat, skills, model) SELECT $4, $1, $5, false, $6, $7, $3, $8, $9::jsonb, $10 FROM card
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
    id, userId, wordsLock(secret, CHAT_LOCK, MOST_LOCKED).lock(words),
  ])) as unknown[];
  if (!done.length) throw new JobFeedbackError("not there any more", 404);
}

/** What goes when a chat is erased. The name of a skill that a business wrote goes too: it can say whose chat it was. */
const EMPTY = `chat = NULL, line = NULL, bot_id = NULL, user_id = NULL, message_id = NULL, help_told = NULL,
  skills = (SELECT jsonb_agg(s) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(skills) = 'array' THEN skills ELSE '[]'::jsonb END) s WHERE s->>'from' <> 'business')`;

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

/** How support was asked for with a chat, as the owner of the platform reads it. */
export type SentHelp = { state: string; kind: string; told: string };
export type FeedbackRow = { id: string; role: string; at: string; until: string; line: string; opened: boolean; skills: string[]; model: string; help: SentHelp | null };
/** One skill, or "No skill": how many chats of the last KEEP_DAYS days went with it, in how many of them support was asked for, and the most
 *  businesses that were helped with the same kind of fault. */
export type SkillCount = { skill: string; chats: number; helps: number; kind: string; businesses: number; look: boolean };
export type FeedbackBoard = { days: number; good: number; not_good: number; unread: number; rows: FeedbackRow[]; skills: SkillCount[]; helps: { count: number; told: number; credits: number } };

/** The same kind of fault with the same skill at this many businesses: then the skill itself may need a look (Ray 2027-01-02). */
export const SEVERAL = 3;
export const NO_SKILL = "No skill";

const until = (at: Date | string) => new Date(new Date(at).getTime() + KEEP_DAYS * DAY_MS).toISOString();
/** "B-BBEE 1.0.0"; the business's own by its name and nothing else. */
const skillName = (s: UsedSkill) => (s.version ? `${s.name} ${s.version}` : s.name);

type Counted = { org: string; skills: UsedSkill[] | null; help_state: string | null; help_kind: string | null };

/** Counts by skill. A business's own skills are one line together, because two businesses' skills of one name are not the same. Pure; tested. */
export function countSkills(rows: Counted[], kindName: (kind: string) => string): SkillCount[] {
  const found = new Map<string, { chats: number; helps: number; kinds: Map<string, Set<string>> }>();
  for (const r of rows) {
    const names = new Set((r.skills ?? []).map((s) => (s.from === "business" ? "A business's own skill" : skillName(s))));
    for (const name of names.size ? names : [NO_SKILL]) {
      const c = found.get(name) ?? { chats: 0, helps: 0, kinds: new Map<string, Set<string>>() };
      found.set(name, c);
      c.chats += 1;
      if (!r.help_state) continue;
      c.helps += 1;
      if (r.help_kind) c.kinds.set(r.help_kind, (c.kinds.get(r.help_kind) ?? new Set()).add(r.org));
    }
  }
  return [...found]
    .map(([skill, c]) => {
      const [kind, orgs] = [...c.kinds].sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))[0] ?? ["", new Set<string>()];
      return { skill, chats: c.chats, helps: c.helps, kind: kind && kindName(kind), businesses: orgs.size, look: orgs.size >= SEVERAL };
    })
    .sort((a, b) => Number(b.look) - Number(a.look) || b.chats - a.chats || a.skill.localeCompare(b.skill));
}

type Kept = { id: string; role: string; at: Date | string; line: string | null; opened: boolean; skills: UsedSkill[] | null; model: string | null; help_state: string | null; help_kind: string | null; help_told: string | null };

const shown = (r: Kept, open: (locked: string) => string | undefined, kindName: (kind: string) => string): FeedbackRow => ({
  id: r.id, role: r.role, at: new Date(r.at).toISOString(), until: until(r.at), line: (r.line && open(r.line)) || "", opened: r.opened,
  skills: (r.skills ?? []).map(skillName), model: r.model ?? "",
  help: r.help_state ? { state: r.help_state, kind: r.help_kind ? kindName(r.help_kind) : "", told: (r.help_told && open(r.help_told)) || "" } : null,
});

const ROW = `id, role, at, line, skills, model, help_state, help_kind, help_told`;
const asIs = (kind: string) => kind;

/** The week's counts, and the chats that are still kept, newest first. No name of a person or a business. */
export async function feedbackBoard(query: SqlQuery, secret: string, days: number, now: Date = new Date(), kindName: (kind: string) => string = asIs): Promise<FeedbackBoard> {
  await eraseOldChats(query, now);
  const { open } = wordsLock(secret, CHAT_LOCK, MOST_LOCKED);
  const [n] = (await query(
    `SELECT count(*) FILTER (WHERE good AND at > $1)::int AS good, count(*) FILTER (WHERE NOT good AND at > $1)::int AS bad,
            count(*) FILTER (WHERE chat IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sticks_job_feedback_opened o WHERE o.feedback_id = f.id))::int AS unread,
            count(*) FILTER (WHERE help_at > $1)::int AS helps, count(*) FILTER (WHERE help_at > $1 AND help_state = 'told')::int AS told,
            COALESCE(sum(help_micros) FILTER (WHERE help_at > $1), 0) AS micros
       FROM sticks_job_feedback f`,
    [new Date(now.getTime() - days * DAY_MS)],
  )) as Array<{ good: number; bad: number; unread: number; helps: number; told: number; micros: string | number }>;
  const rows = (await query(
    `SELECT ${ROW}, EXISTS (SELECT 1 FROM sticks_job_feedback_opened o WHERE o.feedback_id = f.id) AS opened
       FROM sticks_job_feedback f WHERE chat IS NOT NULL ORDER BY at DESC LIMIT ${LISTED}`,
  )) as Kept[];
  const counted = (await query(
    `SELECT s."organizationId" AS org, f.skills, f.help_state, f.help_kind FROM sticks_job_feedback f JOIN bots b ON b.id = f.bot_id JOIN spaces s ON s.id = b."spaceId" WHERE f.chat IS NOT NULL`,
  )) as Counted[];
  return {
    days, good: n?.good ?? 0, not_good: n?.bad ?? 0, unread: n?.unread ?? 0,
    rows: rows.map((r) => shown(r, open, kindName)),
    skills: countSkills(counted, kindName),
    helps: { count: n?.helps ?? 0, told: n?.told ?? 0, credits: Math.ceil(Number(n?.micros ?? 0) / MICROS_PER_CREDIT) },
  };
}

/** One chat that was sent, and a note of who opened it. Undefined when it is not there any more. */
export async function openChat(query: SqlQuery, secret: string, id: unknown, by: string, now: Date = new Date(), kindName: (kind: string) => string = asIs): Promise<(FeedbackRow & { messages: ChatLine[] }) | undefined> {
  await eraseOldChats(query, now);
  if (typeof id !== "string") return undefined;
  const { open } = wordsLock(secret, CHAT_LOCK, MOST_LOCKED);
  const [r] = (await query(`SELECT ${ROW}, chat FROM sticks_job_feedback WHERE id = $1 AND chat IS NOT NULL`, [id])) as Array<Kept & { chat: string }>;
  const words = r && open(r.chat);
  if (!r || words === undefined) return undefined;
  await query(`INSERT INTO sticks_job_feedback_opened (feedback_id, by_person, at) VALUES ($1, $2, $3)`, [id, by, now]);
  return { ...shown({ ...r, opened: true }, open, kindName), messages: JSON.parse(words) as ChatLine[] };
}
