// Rooms between two businesses with different owners (agent queue item 299; Ray 2026-12-21: either owner invites, the other
// must accept, each picks which Stick answers and what is shared). Pulsar (core pulsar/business_rooms.py) holds the rooms.
// This is the Sticks' part:
//
//   1. POST /internal/rooms/question {site, question, try, stick, user, task}. Another business asked something. The Stick the
//      owner picked for that room gets one run with that task: {status: "woken"}. The same question and try again starts
//      nothing. {status: "later"} when it can't start now, {status: "nobody"} when that Stick is gone; Pulsar asks again.
//   2. The Stick calls hand_in_answer (patch 0098). Pulsar takes it only from the Stick that was picked, checks the words and
//      keeps it in its own business. The owner reads it in the app, on that Stick's page or in the room, and their yes
//      there goes straight to Pulsar. Nothing here can send it.
//   3. POST /internal/rooms/note {site, note, user, text}. Something happened in a room (an invitation, an answer). The
//      owner's most senior Stick says so in its chat, once, with no model turn: {status: "told" | "later" | "nobody"}.
import type { DutyState } from "./duty.js";
import { effectiveKind } from "./hiring.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { ROOM_CALLS_TABLE_SQL } from "./rooms-tables.js";
import { cleanOutgoing } from "./swear-filter.js";
import type { Lead } from "./tender-asks.js";
import { notPrivateSql } from "./private-stick-key.js";

export const ROOM_QUESTION_PATH = "/internal/rooms/question";
export const ROOM_NOTE_PATH = "/internal/rooms/note";
export const ROOM_ANSWER_PATH = "/internal/rooms/hand-in";
export const ROOMS_PLUGIN = "rooms";

export type RoomDeps = {
  query: SqlQuery;
  /** Whether this person owns this business: only an owner can send an answer. */
  isOwner: (org: string, userId: string) => Promise<boolean>;
  /** Whether nothing may start for this business now: an update, a move, or Claude is down. */
  held: (org: string) => boolean;
  duty: (stick: string) => Promise<DutyState>;
  /** The name the business's Pulsar knows this person by; undefined when they are not in it. */
  personName: (stick: string, userId: string) => Promise<string | undefined>;
  /** Whether the Stick has its Pulsar account; without one it could not hand anything in. */
  hasAccount: (stick: string) => Promise<boolean>;
  /** Starts a run of a Stick. `asked`: the owner asked for it, not another business or the week (tender-ask-store.ts). */
  /** `keep`: one line written beside the new run, whose id is its $1. */
  startStick: (stick: Lead, prompt: string, asked?: boolean, keep?: { sql: string; values: string[] }) => Promise<void>;
  postNote: (stick: Lead, text: string) => Promise<void>;
};

export const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,139}$/;
const MAX_TASK = 4_000;
const MAX_NOTE = 400;

export type RoomQuestion = { question: string; try: number; stick: string; user?: string; task: string };
export type RoomNote = { note: string; user: string; text: string };

/** Pulsar's question, checked; undefined when it is not one. Pure; tested. */
export function readQuestion(body: Record<string, unknown>): RoomQuestion | undefined {
  const { question, stick, task } = body;
  const attempt = body.try;
  if (typeof question !== "string" || !NAME.test(question)) return undefined;
  if (typeof stick !== "string" || !NAME.test(stick)) return undefined;
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1 || attempt > 100) return undefined;
  if (typeof task !== "string" || !task.trim() || task.length > MAX_TASK) return undefined;
  const user = typeof body.user === "string" ? body.user.trim().toLowerCase() : "";
  return { question, stick, try: attempt, task: task.trim(), ...(user ? { user } : {}) };
}

/** Pulsar's note, checked; undefined when it is not one. Pure; tested. */
export function readNote(body: Record<string, unknown>): RoomNote | undefined {
  const { note, user, text } = body;
  if (typeof note !== "string" || !NAME.test(note)) return undefined;
  if (typeof user !== "string" || !user.trim()) return undefined;
  if (typeof text !== "string" || !text.trim() || text.length > MAX_NOTE) return undefined;
  return { note, user: user.trim().toLowerCase(), text: text.trim() };
}

/** The Stick's whole task. Pure; tested. */
export function questionPrompt(q: RoomQuestion): string {
  return [
    q.task,
    "Look the answer up in this business's own records with your tools, reading only. Never guess a price, a date or whether " +
      "something is there: when you can't find it, say so in the answer, or hand in nothing and tell your owner why.",
    `Then call hand_in_answer once with question "${q.question}", the answer, and a note for your owner that says where you have it from. ` +
      "Your owner reads the answer on your page in the app and sends it from there, so don't ask them yourself and don't send it any other way.",
    "End with one short line to your owner that an answer waits for their yes on your page, without repeating it.",
  ].join("\n\n");
}

/** Two first calls at once make the table once: PostgreSQL refuses a second CREATE TABLE IF NOT EXISTS beside the first. */
export async function ensureCalls(query: SqlQuery): Promise<void> {
  await ensureTable(query, ROOM_CALLS_TABLE_SQL);
  await query(`DELETE FROM sticks_room_calls WHERE created_at < now() - interval '120 days'`, []);
}

/** Does something once for a call of Pulsar's: noted first, so two calls at once never do it twice. */
export async function once(query: SqlQuery, org: string, call: string, bot: string, what: () => Promise<void>): Promise<void> {
  const mine = (await query(
    `INSERT INTO sticks_room_calls (org_id, call, bot_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING bot_id`,
    [org, call, bot],
  )) as unknown[];
  if (!mine.length) return;
  try {
    await what();
  } catch (error) {
    await query(`DELETE FROM sticks_room_calls WHERE org_id = $1 AND call = $2`, [org, call]);
    throw error;
  }
}

export type TeamStick = Lead & { spawnKey: string | null; description: string | null; parentBotId: string | null; parentKey: string | null; parentDescription: string | null };

/** The business's Sticks, oldest first. */
export async function teamOf(query: SqlQuery, org: string, only?: string): Promise<TeamStick[]> {
  return (await query(
    `SELECT b.id, b."spaceId", b."userId", b."spawnKey", b.description, b."parentBotId", p."spawnKey" AS "parentKey", p.description AS "parentDescription"
       FROM bots b JOIN spaces s ON s.id = b."spaceId" LEFT JOIN bots p ON p.id = b."parentBotId"
      WHERE s."organizationId" = $1 AND b."archivedAt" IS NULL AND ${notPrivateSql('b."spawnKey"')}${only === undefined ? "" : " AND b.id = $2"} ORDER BY b."createdAt" ASC, b.id ASC`,
    only === undefined ? [org] : [org, only],
  )) as TeamStick[];
}

export const kindOf = (s: TeamStick) => effectiveKind(s, s.parentBotId ? { spawnKey: s.parentKey, description: s.parentDescription } : undefined);
export const lead = ({ id, spaceId, userId }: TeamStick): Lead => ({ id, spaceId, userId });

export type QuestionAnswer = { status: "woken" | "later" | "nobody" };

/** Starts the Stick the owner picked for this room, once for each question and try. */
export async function askStick(deps: RoomDeps, org: string, q: RoomQuestion): Promise<QuestionAnswer> {
  const { query } = deps;
  await ensureCalls(query);
  const call = `question ${q.question} ${q.try}`;
  if (((await query(`SELECT bot_id FROM sticks_room_calls WHERE org_id = $1 AND call = $2`, [org, call])) as unknown[]).length) return { status: "woken" };
  const [stick] = await teamOf(query, org, q.stick);
  if (!stick) return { status: "nobody" };
  // Somebody can run a business without the owner's role in it (an administrator of the platform's own businesses): then
  // the person Pulsar names for this room must be the one the Stick belongs to.
  const theirs = async () => q.user !== undefined && (await deps.personName(stick.id, stick.userId))?.trim().toLowerCase() === q.user;
  if (!(await deps.isOwner(org, stick.userId)) && !(await theirs())) return { status: "nobody" };
  if (deps.held(org) || !(await deps.hasAccount(stick.id)) || !(await deps.duty(stick.id)).on_duty) return { status: "later" };
  await once(query, org, call, stick.id, () => deps.startStick(lead(stick), questionPrompt(q)));
  return { status: "woken" };
}

export type NoteAnswer = { status: "told" | "later" | "nobody" };

/** Tells the owner in the chat of their most senior Stick, once. */
export async function tellOwner(deps: RoomDeps, org: string, n: RoomNote): Promise<NoteAnswer> {
  const { query } = deps;
  await ensureCalls(query);
  if (deps.held(org)) return { status: "later" };
  const mine: TeamStick[] = [];
  const names = new Map<string, boolean>();
  for (const s of await teamOf(query, org)) {
    if ((s.spawnKey ?? "").startsWith("sticks-") && kindOf(s) !== "chief") continue; // the platform's own Sticks
    if (!names.has(s.userId)) names.set(s.userId, (await deps.personName(s.id, s.userId))?.trim().toLowerCase() === n.user);
    if (names.get(s.userId)) mine.push(s);
  }
  const chief = mine.find((s) => kindOf(s) === "chief");
  const stick = chief ?? mine[0];
  if (!stick) return { status: "nobody" };
  await once(query, org, `note ${n.note}`, stick.id, () => deps.postNote(lead(stick), n.text));
  return { status: "told" };
}

// ---- the answer -------------------------------------------------------------------------------------

export function roomsPluginDocument(engineUrl: string): unknown {
  const text = (description: string) => ({ type: "string", description });
  return {
    openapi: "3.0.3",
    info: { title: "Answers to other businesses", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [ROOM_ANSWER_PATH]: {
        post: {
          operationId: "hand_in_answer",
          summary: "Hand in the answer another business asked for; the owner reads it in the app and sends it.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["question", "answer"],
                  properties: {
                    question: text("The question's name, as the task gives it"),
                    answer: text("The whole answer, as the other business will read it"),
                    note: text("For your owner only: where you have it from"),
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Handed in" } },
        },
      },
    },
  };
}

/** One command as this Stick; undefined while it has no account. */
export type RoomGateway = (stick: string) => Promise<((cmd: string, payload: Record<string, unknown>) => Promise<unknown>) | undefined>;
export type HandInReply = { status: 200 | 400 | 403 | 503; body: Record<string, unknown> };

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** hand_in_answer: the Stick's answer goes to Pulsar, which keeps it for the owner. Nothing leaves the business. */
export async function handInAnswer(gateway: RoomGateway, stick: string, body: Record<string, unknown>): Promise<HandInReply> {
  const question = str(body.question);
  const words = cleanOutgoing({ answer: str(body.answer) }, ["answer"]);
  if (!question || !words.answer) return { status: 400, body: { error: "Pass the question from your task and the whole answer. Nothing was handed in." } };
  const call = await gateway(stick);
  if (!call) return { status: 503, body: { error: "This Stick has no Pulsar account yet. Nothing was handed in." } };
  const kept = (await call("api.rooms.hand_in", { question, text: words.answer, note: str(body.note) }).catch(() => undefined)) as Record<string, unknown> | null | undefined;
  if (!kept || typeof kept !== "object" || !str(kept.text)) {
    return { status: 400, body: { error: str(kept && typeof kept === "object" ? kept.message : "") || "The business's system did not answer. Try again in a minute." } };
  }
  return { status: 200, body: { handed_in: true, note: "Your owner now reads it on your page in the app. Nothing goes out before their yes, and you do nothing more for it." } };
}
