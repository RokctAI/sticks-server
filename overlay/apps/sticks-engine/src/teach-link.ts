// Teach a Stick (Chrome extension, RokctAI/sticks-web extensions/teach-a-stick). The owner copies a teach link from
// the Stick's page in the Sticks app, pastes it into the extension, shows the task once in their own browser, and the
// extension posts the steps here. The link carries a token of its own that reaches only this Stick's two teach routes:
//   GET  <base>/teach/<stickId>            Authorization: Bearer <token>  -> { name }
//   POST <base>/teach/<stickId>/lessons    Authorization: Bearer <token>  { version: 1, startedAt, endedAt, steps }
// The token is stored hashed and expires after TEACH_LINK_DAYS; making a new link for the same Stick and owner retires
// the old one. Lessons are kept in
// our own table, and the Stick gets one queued run in its chat asking it to write the steps up as a checklist skill.
import { createHash, randomBytes } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";

export const TEACH_TABLES_SQL = [
  `CREATE TABLE IF NOT EXISTS sticks_teach_tokens (
  token_hash text PRIMARY KEY,
  bot_id text NOT NULL,
  user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE INDEX IF NOT EXISTS sticks_teach_tokens_bot ON sticks_teach_tokens (bot_id, user_id)`,
  `CREATE TABLE IF NOT EXISTS sticks_teach_lessons (
  id text PRIMARY KEY,
  bot_id text NOT NULL,
  user_id text NOT NULL,
  lesson jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
)`,
];

export const MAX_STEPS = 300;
export const MAX_STEP_TEXT = 1000;
export const MAX_IMAGE_CHARS = 400_000;
export const MAX_LESSON_BYTES = 8_000_000;

export class TeachError extends Error {
  constructor(message: string, readonly status: 400 | 401 | 404 | 413) {
    super(message);
  }
}

/** How long a teach link works. The owner makes a new one when it lapses. */
export const TEACH_LINK_DAYS = 7;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export async function ensureTeachTables(query: SqlQuery): Promise<void> {
  for (const s of TEACH_TABLES_SQL) await query(s, []);
  // Links made before expiry existed get one from the day this runs.
  await query(`ALTER TABLE sticks_teach_tokens ADD COLUMN IF NOT EXISTS expires_at timestamptz NOT NULL DEFAULT now() + interval '${TEACH_LINK_DAYS} days'`, []);
}

/** Makes the teach link for one Stick and one owner. An older link for the same pair stops working. */
export async function mintTeachLink(
  query: SqlQuery,
  baseUrl: string,
  botId: string,
  userId: string,
  random: () => string = () => randomBytes(24).toString("base64url"),
  now: Date = new Date(),
): Promise<{ url: string; expiresAt: string }> {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (!/^https:\/\//.test(base)) throw new TeachError("teach links need an https engine address", 400);
  const token = `stt_${random()}`;
  const expiresAt = new Date(now.getTime() + TEACH_LINK_DAYS * 24 * 60 * 60 * 1000);
  await query(`DELETE FROM sticks_teach_tokens WHERE bot_id = $1 AND user_id = $2`, [botId, userId]);
  await query(`INSERT INTO sticks_teach_tokens (token_hash, bot_id, user_id, expires_at) VALUES ($1, $2, $3, $4)`, [hash(token), botId, userId, expiresAt]);
  return { url: `${base}/teach/${encodeURIComponent(botId)}?t=${encodeURIComponent(token)}`, expiresAt: expiresAt.toISOString() };
}

/** The owner a teach token stands for, when it belongs to this Stick. */
export async function ownerOfTeachToken(query: SqlQuery, botId: string, authorization: string | undefined, now: Date = new Date()): Promise<string> {
  const token = authorization?.startsWith("Bearer stt_") ? authorization.slice("Bearer ".length) : undefined;
  if (!token) throw new TeachError("teach link required", 401);
  const rows = (await query(
    `SELECT user_id FROM sticks_teach_tokens WHERE token_hash = $1 AND bot_id = $2 AND expires_at > $3 LIMIT 1`,
    [hash(token), botId, now],
  )) as Array<{ user_id: string }>;
  if (!rows[0]) throw new TeachError("this teach link has expired", 401);
  return rows[0].user_id;
}

export type LessonStep = { text: string; redacted: boolean; url?: string; image?: string };
export type Lesson = { version: 1; startedAt: string; endedAt: string; steps: LessonStep[] };

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);

/** Checks the extension's lesson and keeps only what the Stick needs. Sensitive values never arrive (the extension drops them). */
export function readLesson(body: unknown): Lesson {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.version !== 1) throw new TeachError("unsupported lesson version", 400);
  if (!Array.isArray(b.steps) || b.steps.length === 0) throw new TeachError("a lesson needs at least one step", 400);
  if (b.steps.length > MAX_STEPS) throw new TeachError(`a lesson takes at most ${MAX_STEPS} steps`, 413);
  const steps = b.steps.map((raw, i): LessonStep => {
    const s = (raw ?? {}) as Record<string, unknown>;
    const text = str(s.text, MAX_STEP_TEXT)?.trim();
    if (!text) throw new TeachError(`step ${i + 1} has no text`, 400);
    const image = typeof s.image === "string" && /^data:image\/(jpeg|png);base64,/.test(s.image) && s.image.length <= MAX_IMAGE_CHARS ? s.image : undefined;
    const url = str(s.url, 500);
    return { text, redacted: s.redacted === true, ...(url ? { url } : {}), ...(image ? { image } : {}) };
  });
  return { version: 1, startedAt: str(b.startedAt, 40) ?? "", endedAt: str(b.endedAt, 40) ?? "", steps };
}

export async function saveLesson(query: SqlQuery, botId: string, userId: string, lesson: Lesson, id: string = randomBytes(12).toString("hex")): Promise<string> {
  await query(`INSERT INTO sticks_teach_lessons (id, bot_id, user_id, lesson) VALUES ($1, $2, $3, $4)`, [id, botId, userId, JSON.stringify(lesson)]);
  return id;
}

/**
 * Puts the lesson in the Stick's taught-skills list (upstream taught_skills) as a draft for the owner to check,
 * beside skills taught on its own computer. The steps are the lesson's step texts; the Stick refines the draft.
 */
export async function draftTaughtSkill(query: SqlQuery, at: { spaceId: string; botId: string; userId: string }, lesson: Lesson, id: string = `tch${randomBytes(10).toString("hex")}`): Promise<string> {
  const day = (lesson.startedAt || new Date().toISOString()).slice(0, 10);
  const playbook = {
    whenToUse: "",
    inputs: [],
    steps: lesson.steps.map((s) => s.text),
    howToCheck: "",
    whatToReturn: "",
    approvalBoundaries: lesson.steps.some((s) => s.redacted) ? "Ask the owner for every private value; never store one." : "",
    failureHandling: "",
  };
  await query(
    `INSERT INTO taught_skills (id, "spaceId", "botId", "userId", name, goal, status, playbook, "stoppedAt", "updatedAt") VALUES ($1, $2, $3, $4, '', $5, 'draft', $6, now(), now())`,
    [id, at.spaceId, at.botId, at.userId, `Shown in Chrome on ${day}`, JSON.stringify(playbook)],
  );
  return id;
}

/** What the Stick is asked to do with a lesson. Text only: pictures stay in the lesson row. */
export function lessonPrompt(lesson: Lesson, lessonId: string, skillId?: string): string {
  const lines = lesson.steps.map((s, i) => `${i + 1}. ${s.text}${s.image ? " (picture saved)" : ""}`);
  return [
    "Your owner just showed you a task in their browser with Teach a Stick.",
    `Lesson ${lessonId}, ${lesson.steps.length} steps:`,
    ...lines,
    "",
    ...(skillId ? [`It is in your taught skills as draft ${skillId}. Give it a clear name and fill in when to use it and how to check it.`] : ["Write this up as a checklist skill with a clear name."]),
    " Steps marked as a private value were not recorded: ask your owner for those each time, never guess or store them. Ask your owner about anything unclear, then offer one supervised trial run.",
  ].join("\n");
}
