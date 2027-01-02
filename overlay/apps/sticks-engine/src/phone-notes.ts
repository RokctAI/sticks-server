// What a phone's notification may do with a question (Ray 2026-12-25: "Yes, build all three"): approve or decline it right
// there, or only open the app; and the morning brief that today's notification stands for. Read by the Sticks app
// (GET /internal/phone-notes), answered with POST /internal/phone-notes.
//
// The server decides, never the app. A yes from the notification is offered only for an email or a message a Stick wrote,
// when the notification can show all of it: to whom, the subject and every word. Anything else opens the app: money,
// signatures, tenders, websites, sign-ins, changes in the books, typed answers, files going along, and what is too long.
//
// `seal` is the question as the person saw it. An answer to a question that changed since is refused, as is one to a
// question that was answered elsewhere, so nothing goes out twice or unread.
import { createHash } from "node:crypto";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { contentEncryptionOf } from "../../../packages/db/src/encryption/content-encryption.ts";
import { type Block, eachOnce, isMap, type WaitingRow, waitingRows, words } from "./home.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { BRIEF_NAME } from "./lead-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { type Answered, answerWaiting } from "./waiting.js";

/** What an open notification shows without cutting; more is read in the app. */
const MOST_LETTERS = 420;
const MOST_LINES = 9;

export type PhoneAsk = {
  message: string;
  stick: { id: string; name: string };
  /** It may be answered from the notification. */
  one_tap: boolean;
  /** It would be, were it not too long to read there. */
  long: boolean;
  draft: { kind: "email" | "message"; to: string; subject: string; body: string } | null;
  seal: string;
};

const sealOf = (b: Block) => createHash("sha256").update(JSON.stringify([b.text, b.detail, b.outgoingDraft, b.actions])).digest("hex").slice(0, 32);
const has = (b: Block, id: string) => Array.isArray(b.actions) && b.actions.some((a) => isMap(a) && a.id === id);

/** What may stand on a question that is approved from the notification. Anything else on it is something the notification
 *  doesn't show, so the app has to. */
const KNOWN = new Set(["kind", "text", "detail", "detailFormat", "status", "approvalEffectId", "outgoingDraft", "ownWords", "app", "about", "actions"]);
const PLAIN = new Set(["kind", "to", "subject", "body"]);

/** Nothing to show: no words, no list, no file. */
const empty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

/** A detail that only repeats the draft: its values and their names, with nothing left over (a file, a copy to somebody). */
function onlyTheDraft(detail: string, values: Block): boolean {
  let rest = detail;
  for (const v of [values.body, values.subject, values.to]) {
    for (const said of [words(v), JSON.stringify(words(v)).slice(1, -1)]) if (said) rest = rest.split(said).join(" ");
  }
  return !/[\p{L}\p{N}]/u.test(rest.replace(/\b(to|subject|body|text|message|recipient)\b/gi, " "));
}

/** An email as the engine writes it out in the question itself (ask-words.ts): whom it goes to, the subject, and after an
 *  empty line every word of it, with the reason when it was held for one. Null when it says more than that above the
 *  words (a copy to somebody, another sender, files) or can't be sent from here. */
const WRITTEN = /^Send this email to ([^\n]+?)(?: from your (?:Gmail|mailbox))?\?\n\nSubject: ([^\n]+)\n\n(\S[\s\S]*)$/;
function mailOf(b: Block): Block | null {
  if ((b.app !== "Gmail" && b.app !== "Email") || !empty(b.detail) || typeof b.text !== "string") return null;
  const m = WRITTEN.exec(b.text);
  if (!m || / with a copy to | from my own address$/.test(m[1]!)) return null;
  return { kind: "email", to: m[1], subject: m[2], body: m[3]!.trimEnd() };
}

/** What the notification may do with this question. Pure; tested. */
export function phoneAsk(row: Pick<WaitingRow, "waiting" | "block">): PhoneAsk {
  const b = row.block;
  const ask: PhoneAsk = {
    message: row.waiting.message,
    stick: { id: row.waiting.stick.id, name: row.waiting.stick.name },
    one_tap: false,
    long: false,
    draft: null,
    seal: sealOf(b),
  };
  const written = isMap(b.outgoingDraft) ? undefined : mailOf(b);
  const v = isMap(b.outgoingDraft) ? b.outgoingDraft.values : written;
  if (!isMap(v) || (v.kind !== "email" && v.kind !== "message") || !has(b, "allow") || !has(b, "deny")) return ask;
  if (Object.keys(b).some((k) => !KNOWN.has(k) && !empty(b[k])) || Object.keys(v).some((k) => !PLAIN.has(k) && !empty(v[k]))) return ask;
  const draft = { kind: v.kind, to: words(v.to), subject: words(v.subject), body: words(v.body) } as NonNullable<PhoneAsk["draft"]>;
  if (!draft.to || !draft.body || (!written && !onlyTheDraft(words(b.detail), v))) return ask;
  const all = [draft.to, draft.subject, draft.body].filter(Boolean).join("\n");
  ask.long = all.length > MOST_LETTERS || all.split("\n").length > MOST_LINES;
  ask.one_tap = !ask.long;
  return ask.one_tap ? { ...ask, draft } : ask;
}

const BRIEF_SQL = `SELECT r."botId" AS stick,
    (SELECT x.id FROM runs x WHERE x."routineId" = r.id AND x.status = 'completed' AND x."completedAt" >= $3 ORDER BY x."completedAt" DESC LIMIT 1) AS run
  FROM routines r JOIN bots b ON b.id = r."botId"
 WHERE r."userId" = $1 AND r.name = $2 AND r.active AND b."archivedAt" IS NULL ORDER BY (b."spawnKey" = $4) IS TRUE DESC, r."createdAt" LIMIT 1`;

/** The chief of staff who gives this person a morning brief, and that brief's words once it is there. */
export type Brief = { stick: string; text: string | null };

export type PhoneNotes = { asks: PhoneAsk[]; brief: Brief | null };

type Deps = { prisma: PrismaClient; query: SqlQuery; asSystem: <T>(fn: () => Promise<T>) => Promise<T>; reports: (stick: string) => Promise<boolean> };

/** `since`: the start of the person's day. No brief when nobody gives this person one, they switched it off, or this chief
 *  reports to the senior one, whose brief comes first (weekly-briefing.ts). */
export async function phoneNotes(deps: Deps, userId: string, since: Date): Promise<PhoneNotes> {
  const [asks, [routine]] = await Promise.all([
    deps.asSystem(async () => eachOnce(await waitingRows(deps.prisma, userId))),
    deps.query(BRIEF_SQL, [userId, BRIEF_NAME, since, SENIOR_CHIEF_SPAWN_KEY]) as Promise<Array<{ stick: string; run: string | null }>>,
  ]);
  const own = routine && !(await deps.reports(routine.stick));
  return { asks: asks.map(phoneAsk), brief: own ? { stick: routine.stick, text: routine.run ? await briefText(deps, routine.run) : null } : null };
}

/** The brief as the chat shows it: the words of its last message. */
async function briefText(deps: Deps, runId: string): Promise<string | null> {
  return deps.asSystem(async () => {
    const run = await deps.prisma.run.findUnique({ where: { id: runId }, select: { spaceId: true } });
    if (!run) return null;
    await contentEncryptionOf(deps.prisma)?.ring.all(run.spaceId);
    const m = await deps.prisma.message.findFirst({ where: { runId, role: "bot" }, orderBy: { seq: "desc" }, select: { blocks: true } });
    const said = (Array.isArray(m?.blocks) ? (m.blocks as unknown[]) : []).filter(isMap).filter((b) => b.kind === "text").map((b) => words(b.text)).filter(Boolean);
    return said.join("\n\n") || null;
  });
}

export type PhoneAnswered = Answered | { status: 409; body: { error: "changed" | "open_the_app" } };

/** One tap on the notification. 409 `not_waiting` when it was answered before, `changed` when it isn't what they saw. */
export async function answerFromPhone(rows: WaitingRow[], given: { message?: unknown; yes?: unknown; seal?: unknown }, send: Parameters<typeof answerWaiting>[2]): Promise<PhoneAnswered> {
  if (typeof given.yes !== "boolean") return { status: 400, body: { error: "not_an_answer" } };
  const row = rows.find((r) => r.waiting.message === words(given.message));
  if (!row) return { status: 409, body: { error: "not_waiting" } };
  const ask = phoneAsk(row);
  if (ask.seal !== given.seal) return { status: 409, body: { error: "changed" } };
  if (!ask.one_tap) return { status: 409, body: { error: "open_the_app" } };
  return answerWaiting(rows, { message: ask.message, option: given.yes ? "allow" : "deny" }, send);
}
