// Supacharge lesson host (Ray's rulings of 4 Dec, agent .rokct/decision_log.md "Sticks facts"). One host Stick per
// lesson run: lessons run three times a day and every run gets a new Stick, even a repeat of the same lesson.
// Recorded lessons get none (the app gives a recording no chat lane). When the run ends the Stick is destroyed,
// which wipes its memory: deleting the bots row cascades to its threads, external conversations (one per student
// chat), memory documents, scratchpad and routines (upstream schema, onDelete: Cascade). Its Pulsar account is
// disabled, which also deletes its Pulsar tokens; the account row stays only for Pulsar's audit trail of writes.
//
// The host is stateless: it keeps no notes. Each student message reaches it with only the script already taught
// at that moment (the app slices it: lms_sdk taughtScriptSoFar), so the instruction tells it to answer only from
// what the message carries.
import { randomUUID } from "node:crypto";

import type { SqlQuery } from "./plugin-draft-store.js";
import { STATELESS_DISABLED_TOOLS } from "./stateless-stick.js";

export const LESSON_HOST_SPAWN_PREFIX = "lesson-host:";
export const LESSON_HOST_COLOR = "#2F80ED";
export const LESSON_HOST_INSTRUCTIONS = [
  "You host one live lesson. Each student writes to you in their own private chat.",
  "Before every answer, call lesson_script_so_far: it gives the part of the lesson script taught so far. Answer only from that part.",
  "If a student asks about something not taught yet, say it comes later in the lesson and do not teach it now.",
  "Keep no notes, write no memory and make no tasks: when this lesson ends you are removed.",
  "Reply in the language the student writes in.",
  "Be short, kind and clear. If a student needs a person, say the teacher will follow up.",
].join(" ");

export class LessonHostError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/**
 * The host's own space in the tenant's organization (one per run). Students who chat with the host are members of
 * this space only, so they reach the host and nothing else of the school's (upstream scopes every request to the
 * caller's space memberships: packages/db/src/database/scope.ts). A retried start finds the same space.
 */
export async function ensureLessonSpace(
  query: SqlQuery,
  input: { orgId: string; ownerId: string; lessonRunId: unknown; lessonTitle: string },
  now: Date = new Date(),
): Promise<string> {
  if (!validRunId(input.lessonRunId)) throw new LessonHostError("lesson run id is invalid", 400);
  const name = `Lesson: ${input.lessonTitle}`.slice(0, 120);
  const key = lessonHostSpawnKey(input.lessonRunId);
  const found = (await query(
    `SELECT s.id FROM spaces s JOIN bots b ON b."spaceId" = s.id WHERE s."organizationId" = $1 AND b."spawnKey" = $2 LIMIT 1`,
    [input.orgId, key],
  )) as Array<{ id: string }>;
  if (found[0]) return found[0].id;
  const id = randomUUID();
  await query(`INSERT INTO spaces (id, "organizationId", name, "isDefault", "createdAt") VALUES ($1, $2, $3, false, $4)`, [id, input.orgId, name, now]);
  await query(
    `INSERT INTO space_members (id, "spaceId", "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, $4, 'owner', $5)
     ON CONFLICT ("spaceId", "userId") DO NOTHING`,
    [randomUUID(), id, input.orgId, input.ownerId, now],
  );
  return id;
}

/** The engine user of one student in one lesson space. Removed with the space when the run ends. */
export const lessonStudentUserId = (hostSpaceId: string, student: string) => `lesson-${hostSpaceId}-${student}`;

/** Removes a run's space and the students' engine users made for it (their sign-ins go with them). */
export async function removeLessonSpace(query: SqlQuery, hostSpaceId: string): Promise<void> {
  await query(`DELETE FROM "user" WHERE id LIKE $1`, [`lesson-${hostSpaceId}-%`]);
  await query(`DELETE FROM spaces WHERE id = $1`, [hostSpaceId]);
}

const validRunId = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(s);
export const lessonHostSpawnKey = (lessonRunId: string) => `${LESSON_HOST_SPAWN_PREFIX}${lessonRunId}`;

/**
 * Creates the host Stick for one lesson run, in the given space, owned by the given user. A run that already has a
 * host returns it (a retried start never makes two). Recordings must not call this.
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
    `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "dailyCheckIns", "disabledBuiltinTools", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $10, $9, $9)`,
    [id, input.spaceId, input.userId, `Host: ${input.lessonTitle}`.slice(0, 120), "Hosts one lesson run", LESSON_HOST_INSTRUCTIONS, LESSON_HOST_COLOR, key, now, [...STATELESS_DISABLED_TOOLS]],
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
