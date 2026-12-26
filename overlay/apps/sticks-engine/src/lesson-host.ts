// Supacharge lesson host (Ray's rulings of 4 Dec, agent .rokct/decision_log.md "Sticks facts"). One host Stick per
// lesson run: lessons run three times a day and every run gets a new Stick, even a repeat of the same lesson.
// Recorded lessons get none (the app gives a recording no chat lane). When the run ends the Stick is destroyed,
// which wipes its memory: deleting the bots row cascades to its threads (one per student), external conversations, memory documents, scratchpad and routines (upstream schema, onDelete: Cascade). Its Pulsar account is
// disabled, which also deletes its Pulsar tokens; the account row stays only for Pulsar's audit trail of writes.
//
// The host is stateless: it keeps no notes. Each student message reaches it with only the script already taught
// at that moment (the app slices it: lms_sdk taughtScriptSoFar), so the instruction tells it to answer only from
// what the message carries.
import { randomUUID } from "node:crypto";

import { BUILTIN_TOOL_NAMES } from "../../../packages/contracts/src/bots/builtin-tools.ts";
import { deleteLessonRun, type LessonRunRow, oldLessonRuns } from "./lesson-runs.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { STATELESS_DISABLED_TOOLS } from "./stateless-stick.js";
import { newOrg } from "./tenants.js";

export const LESSON_HOST_SPAWN_PREFIX = "lesson-host:";
export const LESSON_HOST_COLOR = "#2F80ED";
export const LESSON_HOST_INSTRUCTIONS = [
  "You host one live lesson. Each student writes to you in their own private chat.",
  "Before every answer, call lesson_script_so_far: it gives the part of the lesson script taught so far. Answer only from that part.",
  "If a student asks about something not taught yet, say it comes later in the lesson and do not teach it now.",
  "Keep no notes, write no memory and make no tasks: when this lesson ends you are removed.",
  "Reply in the language the student writes in.",
  "Be short, kind and clear.",
  "When a student asks for a person, or writes anything that may mean they are in danger, are being hurt or may hurt themselves, also when it is only hinted at and in any language, call tell_the_school before you answer: kind danger for the second, person for the first. A question about the lesson that speaks of war, death or crime is no reason. If you doubt whether a student is safe, call it.",
  "Then tell the student honestly what it answers. You can't call anybody, and you don't know when somebody reads it or answers, so never say that somebody is coming or will follow up. What it sends can be read by the school's owner, so never say that this stays between you.",
  "To a student who may be in danger, be kind, take it seriously and don't ask for details. Ask them to go to an adult they trust right now, and not to wait for the school. In South Africa they can call Childline on 116, a free call, or the police on 10111, or 112 from a cell phone; anywhere else, the emergency number where they live. To a student who only asks for a person, add that their teacher, a parent or another adult they trust can help sooner.",
].join(" ");

/**
 * What a host may use: the taught part of the script, telling the school that a pupil needs a person (lesson-help.ts), and answering. Everything else is off (the web, a computer,
 * pictures, other Sticks): it answers children, and only from the lesson.
 */
export const LESSON_HOST_TOOLS: readonly string[] = ["lesson_script_so_far", "tell_the_school", "message_user", "react"];
const LESSON_HOST_DISABLED_TOOLS = [...new Set([...STATELESS_DISABLED_TOOLS, ...BUILTIN_TOOL_NAMES])].filter((t) => !LESSON_HOST_TOOLS.includes(t));

export class LessonHostError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/**
 * The host's own organization and space (one per run). Students who chat with the host are members of this
 * organization only: never of the school's, whose member list and files they must not see (the org member list and
 * our storage routes both resolve the caller's organization through the member table). Its owner, and the host
 * Stick's owner, is a synthetic user made for the run ("Lesson host", a .invalid address), so no real staff name or
 * email is in its member list either; it goes with the organization when the run ends.
 */
export async function ensureLessonSpace(
  query: SqlQuery,
  input: { lessonRunId: unknown; lessonTitle: string },
  now: Date = new Date(),
): Promise<{ spaceId: string; ownerId: string }> {
  if (!validRunId(input.lessonRunId)) throw new LessonHostError("lesson run id is invalid", 400);
  const { orgId, spaceId } = await newOrg(query, `Lesson: ${input.lessonTitle}`.slice(0, 120), now);
  const ownerId = lessonOwnerUserId(spaceId);
  await query(
    `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, $4)
     ON CONFLICT (id) DO NOTHING`,
    [ownerId, LESSON_OWNER_NAME, `${ownerId}@lesson.sticks.invalid`, now],
  );
  await query(
    `INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'owner', $4)
     ON CONFLICT ("organizationId", "userId") DO NOTHING`,
    [randomUUID(), orgId, ownerId, now],
  );
  await query(
    `INSERT INTO space_members (id, "spaceId", "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, $4, 'owner', $5)
     ON CONFLICT ("spaceId", "userId") DO NOTHING`,
    [randomUUID(), spaceId, orgId, ownerId, now],
  );
  return { spaceId, ownerId };
}

export const LESSON_OWNER_NAME = "Lesson host";
/** The synthetic owner of one lesson space. Its id starts like the students' so one delete removes them all. */
export const lessonOwnerUserId = (hostSpaceId: string) => `lesson-${hostSpaceId}-owner`;

/** The engine user of one student in one lesson space (a student key is a 32-character hash, never "owner"). Removed with the lesson's organization when the run ends. */
export const lessonStudentUserId = (hostSpaceId: string, student: string) => `lesson-${hostSpaceId}-${student}`;

/** Whether an engine user is a pupil signed in to a live lesson (a space id is a UUID). */
export const isLessonStudent = (userId: string | undefined): boolean => /^lesson-[0-9a-f]{8}-[0-9a-f-]{27}-/.test(userId ?? "");

/**
 * All a pupil may do in the engine: write to the lesson's host, read their own chat with it, and sign out. As a member of
 * the lesson's space they could otherwise make Sticks on the school's credits, open a chat with the other pupils or read
 * who else is in the lesson.
 */
const STUDENT_CALLS = new Set(["/rpc/threads/send", "/rpc/threads/messages", "/api/auth/get-session", "/api/auth/sign-out"]);
export const lessonStudentMayCall = (pathname: string): boolean => STUDENT_CALLS.has(pathname);

/** Removes a run's organization (its space and memberships go with it) and the run's owner and student users. */
export async function removeLessonSpace(query: SqlQuery, hostSpaceId: string): Promise<void> {
  const rows = (await query(`SELECT "organizationId" FROM spaces WHERE id = $1`, [hostSpaceId])) as Array<{ organizationId: string }>;
  await query(`DELETE FROM "user" WHERE id LIKE $1`, [`lesson-${hostSpaceId}-%`]);
  if (rows[0]) await query(`DELETE FROM organization WHERE id = $1`, [rows[0].organizationId]);
  else await query(`DELETE FROM spaces WHERE id = $1`, [hostSpaceId]);
}

const validRunId = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(s);
export const lessonHostSpawnKey = (lessonRunId: string) => `${LESSON_HOST_SPAWN_PREFIX}${lessonRunId}`;

/**
 * Creates the host Stick for one lesson run, in the given space, owned by the given user. A run that already has a
 * host returns it (a retried start never makes two). Recordings must not call this. Its chat is private: every student has
 * one of their own, which no other student sees.
 */
export async function createLessonHost(
  query: SqlQuery,
  input: { spaceId: string; userId: string; lessonRunId: unknown; lessonTitle: string },
  now: Date = new Date(),
): Promise<{ id: string; created: boolean }> {
  if (!validRunId(input.lessonRunId)) throw new LessonHostError("lesson run id is invalid", 400);
  const key = lessonHostSpawnKey(input.lessonRunId);
  const found = (await query(`SELECT id FROM bots WHERE "spaceId" = $1 AND "spawnKey" = $2 LIMIT 1`, [input.spaceId, key])) as Array<{ id: string }>;
  if (found[0]) return { id: found[0].id, created: false };
  const id = randomUUID();
  await query(
    `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "dailyCheckIns", "disabledBuiltinTools", "conversationMode", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $10, 'private', $9, $9)`,
    [id, input.spaceId, input.userId, `Host: ${input.lessonTitle}`.slice(0, 120), "Hosts one lesson run", LESSON_HOST_INSTRUCTIONS, LESSON_HOST_COLOR, key, now, LESSON_HOST_DISABLED_TOOLS],
  );
  return { id, created: true };
}

/**
 * Destroys the host Stick of a lesson run: disables its Pulsar account (which drops its Pulsar tokens), drops the
 * engine's copy of its token and switches, then deletes the Stick, which cascades its chats and memory.
 * Returns false when the run has no host (already destroyed, or never made).
 */
export async function destroyLessonHost(
  query: SqlQuery,
  disablePulsarAccount: (stickId: string) => Promise<void>,
  spaceId: string,
  lessonRunId: unknown,
): Promise<boolean> {
  if (!validRunId(lessonRunId)) throw new LessonHostError("lesson run id is invalid", 400);
  const found = (await query(`SELECT id FROM bots WHERE "spaceId" = $1 AND "spawnKey" = $2 LIMIT 1`, [spaceId, lessonHostSpawnKey(lessonRunId)])) as Array<{ id: string }>;
  const id = found[0]?.id;
  if (!id) return false;
  await disablePulsarAccount(id);
  for (const table of ["sticks_pulsar_tokens", "sticks_keep_going", "sticks_credit_paused"]) {
    const col = table === "sticks_pulsar_tokens" ? "stick_id" : "bot_id";
    const exists = (await query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [table])) as Array<{ ok: boolean }>;
    if (exists[0]?.ok) await query(`DELETE FROM ${table} WHERE ${col} = $1`, [id]);
  }
  await query(`DELETE FROM bots WHERE id = $1`, [id]);
  return true;
}

/**
 * Ends one run: its host with every chat, the lesson's own space with its pupils' sign-ins, and the stored script. Pulsar
 * disables the host's Pulsar account itself, so there is nothing to call. A run from before hosts had a space of their own
 * keeps its host in the school's space. Returns whether a host was there.
 */
export async function endLesson(query: SqlQuery, run: LessonRunRow): Promise<boolean> {
  const removed = await destroyLessonHost(query, async () => {}, run.hostSpaceId ?? run.spaceId, run.runId);
  if (run.hostSpaceId) await removeLessonSpace(query, run.hostSpaceId);
  await deleteLessonRun(query, run.spaceId, run.runId);
  return removed;
}

export const END_OLD_LESSONS_EVERY_MS = 5 * 60_000;

/**
 * Ends the lessons that nobody ended (agent queue item 1046). Pulsar ends a run when its live window closes, from the
 * lesson's record; when that record is deleted while the lesson is on air, or its school is gone, no end ever comes, and who
 * was in could go on writing on the school's credits until their sign-in runs out. One that can't be ended doesn't hold up
 * the others and is tried again at the next look. Returns the runs it ended.
 */
export async function endOldLessons(query: SqlQuery, failed: (run: LessonRunRow, error: unknown) => void, now: Date = new Date()): Promise<string[]> {
  const ended: string[] = [];
  for (const run of await oldLessonRuns(query, now)) {
    try {
      await endLesson(query, run);
      ended.push(run.runId);
    } catch (error) {
      failed(run, error);
    }
  }
  return ended;
}

/** Disables a Stick's Pulsar account with the tenant admin's token (Pulsar api.sticks.disable_account). */
export function pulsarAccountDisabler(
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
  pulsarUrl: string,
  adminToken: string,
): (stickId: string) => Promise<void> {
  return async (stickId) => {
    const res = await fetcher(`${pulsarUrl}/api/method/api.sticks.disable_account`, {
      method: "POST",
      headers: { authorization: `token ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ stick_id: stickId }),
    });
    // 404: the Stick never got a Pulsar account; nothing to disable.
    if (!res.ok && res.status !== 404) throw new LessonHostError("Pulsar could not disable the host's account", 502);
  };
}
