// Regular work the engine gives a Stick by itself: the morning brief, the weekly review, the team's meetings, the market
// check and the invite to personalise a Stick (agent queue item 1149). Each is given once ever and that is written down.
// Before, a pass every 15 minutes looked whether a routine of that name was there and made one when it was not. So what
// an owner had deleted came back, what they had renamed got a second one beside it, and the invite, which upstream
// deletes once it has run, came again. Who wants a deleted one back asks the Stick for it, like any other regular work.
//
// Its schedule goes by the business's own clock (day-limit.ts clockOf), and follows what the engine gives today: other
// days for the brief, other working hours, another time zone. Only while it is still the schedule the engine gave; a time
// or a zone somebody picked stays (keepSchedule). Before 27 Dec 2026 all of it was given in UTC, because no server names
// a zone: the brief of 07:30 came at 09:30 in South Africa.
import { randomUUID } from "node:crypto";

import { nextCronDate, nextCronDateAcross, ONCE_ROUTINE_CRON } from "../../../packages/core/src/routines/schedule.ts";
import type { Lead } from "./board-notes.js";
import { dayIn } from "./day-limit.js";
import { GIVEN_ROUTINES_TABLE_SQL } from "./given-routines-tables.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

export type Gift = {
  name: string;
  prompt: string;
  cron: string;
  /** Schedules it was given with before: one that still has such a schedule gets today's. */
  was?: readonly string[];
  timezone: string;
  /** Whether a run of it tells the person. */
  notify: boolean;
  /** It goes with leading the team: taken off the Stick that led before, it is not given to the next one either. */
  leads: boolean;
};

/** The time zone of a Stick's regular work: each Stick's own, or one for all of them. */
export type Zone = string | ((stickId: string) => Promise<string>);
export const zoneFor = async (zone: Zone, stickId: string): Promise<string> => (typeof zone === "string" ? zone : zone(stickId));
/** What all regular work was given in before its zone was written down. */
export const OLD_ZONE = "UTC";

/** A one-time invite comes a short wait later, so a Stick just made (or just finished onboarding) is ready first. */
const ONCE_AFTER_MS = 30_000;

/** `id`: the routine it was given, while that is still there, whatever it is called today. */
export type Given = { given: boolean; id?: string };

/** Whether the engine gave a Stick this. One from before this was written down, on or paused, counts as given. */
export async function givenRoutine(query: SqlQuery, stick: { id: string }, name: string): Promise<Given> {
  await ensureTable(query, GIVEN_ROUTINES_TABLE_SQL);
  const [had] = (await query(
    `SELECT r.id FROM sticks_given_routines g LEFT JOIN routines r ON r.id = g.routine_id WHERE g.bot_id = $1 AND g.name = $2`,
    [stick.id, name],
  )) as Array<{ id: string | null }>;
  if (had) return had.id ? { given: true, id: had.id } : { given: true };
  const [there] = (await query(`SELECT id FROM routines WHERE "botId" = $1 AND name = $2 ORDER BY "createdAt" LIMIT 1`, [stick.id, name])) as Array<{ id: string }>;
  if (!there) return { given: false };
  await note(query, stick.id, name, there.id);
  return { given: true, id: there.id };
}

const note = (query: SqlQuery, stickId: string, name: string, routineId: string | null) =>
  query(`INSERT INTO sticks_given_routines (bot_id, name, routine_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [stickId, name, routineId]);

/** Gives a Stick this work unless it had it before. `made`: just now. `id`: as in Given. */
export async function giveRoutine(
  query: SqlQuery,
  stick: Lead,
  gift: Gift,
  wake: (routineId: string, at: Date) => Promise<unknown>,
  now: Date,
): Promise<{ made: boolean; id?: string }> {
  const before = await givenRoutine(query, stick, gift.name);
  if (before.given) {
    if (!before.id) return { made: false };
    await keepSchedule(query, stick.id, gift, wake, now);
    return { made: false, id: before.id };
  }
  if (gift.leads) {
    const takenOff = (await query(
      `SELECT 1 FROM sticks_given_routines g JOIN bots b ON b.id = g.bot_id
        WHERE b."spaceId" = $1 AND g.name = $2 AND NOT EXISTS (SELECT 1 FROM routines r WHERE r.id = g.routine_id) LIMIT 1`,
      [stick.spaceId, gift.name],
    )) as unknown[];
    if (takenOff.length) {
      await note(query, stick.id, gift.name, null);
      return { made: false };
    }
  }
  const id = randomUUID();
  const next = gift.cron === ONCE_ROUTINE_CRON ? new Date(now.getTime() + ONCE_AFTER_MS) : nextCronDate(gift.cron, now, gift.timezone);
  // The note and the routine in one statement: never one without the other, and one pass only when two run at once.
  const made = (await query(
    `WITH given AS (INSERT INTO sticks_given_routines (bot_id, name, routine_id, cron, timezone) VALUES ($3, $5, $1, ($7::text[])[1], $8) ON CONFLICT DO NOTHING RETURNING 1)
     INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, "nextRunAt", "createdAt", "updatedAt")
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, true, $11, $9, $10, $10 FROM given RETURNING id`,
    [id, stick.spaceId, stick.id, stick.userId, gift.name, gift.prompt, [gift.cron], gift.timezone, next, now, gift.notify],
  )) as unknown[];
  if (!made.length) return { made: false };
  // Same as upstream's routine create: queue its first wake-up, so it runs without waiting for a restart.
  await wake(id, next);
  return { made: true, id };
}

/** A routine's schedule as it was read, with its next run. */
export type Scheduled = { id: string; crons: string[]; timezone: string; active: boolean; next: Date | string | null };
export const SCHEDULED_SQL = `r.id, r.crons, r.timezone, r.active, r."nextRunAt" AS next`;

/** Gives a routine another schedule. A pause stays. Answers false when somebody changed it since it was read. */
export async function reschedule(query: SqlQuery, r: Scheduled, to: { cron: string; timezone: string }, wake: (routineId: string, at: Date) => Promise<unknown>, now: Date): Promise<boolean> {
  const next = r.active ? firstOf(r.next ? new Date(r.next) : undefined, nextCronDate(to.cron, now, to.timezone), to.timezone, now) : null;
  const moved = (await query(
    `UPDATE routines SET crons = $2, timezone = $3, "nextRunAt" = COALESCE($4, "nextRunAt"), "updatedAt" = $5
      WHERE id = $1 AND crons = $6 AND timezone = $7 AND active = $8 AND "nextRunAt" IS NOT DISTINCT FROM $9 RETURNING id`,
    [r.id, [to.cron], to.timezone, next, now, r.crons, r.timezone, r.active, r.next],
  )) as unknown[];
  if (moved.length && next) await wake(r.id, next);
  return moved.length > 0;
}

/**
 * Work it was given gets the schedule the engine gives today, unless somebody picked another. A pause stays, and so do its
 * name and words. The days and time go together; a zone somebody picked for them stays.
 */
async function keepSchedule(query: SqlQuery, stickId: string, gift: Gift, wake: (routineId: string, at: Date) => Promise<unknown>, now: Date): Promise<void> {
  const [r] = (await query(
    `SELECT ${SCHEDULED_SQL}, g.cron, g.timezone AS zone
       FROM sticks_given_routines g JOIN routines r ON r.id = g.routine_id AND r."botId" = g.bot_id WHERE g.bot_id = $1 AND g.name = $2`,
    [stickId, gift.name],
  )) as Array<Scheduled & { cron: string | null; zone: string | null }>;
  if (!r || gift.cron === ONCE_ROUTINE_CRON || (r.cron === gift.cron && r.zone === gift.timezone)) return;
  const had = r.cron ? [r.cron] : [gift.cron, ...(gift.was ?? [])];
  if (r.crons.length === 1 && had.includes(r.crons[0]!)) {
    const timezone = r.timezone === (r.zone ?? OLD_ZONE) ? gift.timezone : r.timezone;
    // Somebody changed it at this moment: the next pass sees what they picked.
    if (!(await reschedule(query, r, { cron: gift.cron, timezone }, wake, now))) return;
  }
  await query(`UPDATE sticks_given_routines SET cron = $3, timezone = $4 WHERE bot_id = $1 AND name = $2`, [stickId, gift.name, gift.cron, gift.timezone]);
}

/**
 * The next run when the schedule moves: the new time, but not at the price of a day. When the old time is still to come on
 * a day whose new time is past, that run stays once. Never both on one day. Pure; tested.
 */
export function firstOf(old: Date | undefined, next: Date, timezone: string, now: Date): Date {
  if (!old || old <= now || old >= next) return next;
  return dayIn(timezone, old).today === dayIn(timezone, now).today && dayIn(timezone, next).today !== dayIn(timezone, old).today ? old : next;
}

/**
 * Work that goes with leading the team is done by the Stick that leads, and by nobody beside it (agent queue item 1152).
 * One that led before is stopped, once: a chief of staff was hired after it, or is back from the archive. Switched on
 * again by a person it stays on. When that Stick leads again, its own is on again, as it was. So is what the archive
 * stopped: upstream turns back on only what belongs to the person who restores the Stick, and a chief of staff that a
 * sign-up left belongs to nobody who signs in.
 */
export async function followLead(
  query: SqlQuery,
  leads: Lead[],
  names: string[],
  wake: (routineId: string, at: Date) => Promise<unknown>,
  now: Date,
): Promise<void> {
  await ensureTable(query, GIVEN_ROUTINES_TABLE_SQL);
  const ids = leads.map((l) => l.id);
  await query(
    `WITH stopped AS (
       UPDATE routines r SET active = false, "nextRunAt" = NULL, "updatedAt" = $3
         FROM sticks_given_routines g JOIN bots b ON b.id = g.bot_id
        WHERE r.id = g.routine_id AND r."botId" = g.bot_id AND g.name = ANY($2) AND r.active AND NOT g.stood_down
          AND b."archivedAt" IS NULL AND NOT (g.bot_id = ANY($1))
        RETURNING r.id)
     UPDATE sticks_given_routines SET stood_down = true WHERE routine_id IN (SELECT id FROM stopped)`,
    [ids, names, now],
  );
  const back = await query(
    `SELECT r.id, r.active, r.crons, r.timezone FROM sticks_given_routines g JOIN routines r ON r.id = g.routine_id AND r."botId" = g.bot_id
      WHERE g.bot_id = ANY($1) AND g.name = ANY($2) AND (g.stood_down OR (NOT r.active AND r."resumeOnRestore"))`,
    [ids, names],
  );
  await goOn(query, back as Stopped[], wake, now);
}

export type Stopped = { id: string; active: boolean; crons: string[]; timezone: string };

/** Work the engine stopped is on again, at its next time. */
export async function goOn(query: SqlQuery, back: Stopped[], wake: (routineId: string, at: Date) => Promise<unknown>, now: Date): Promise<void> {
  for (const r of back) {
    const next = r.active ? null : nextCronDateAcross(r.crons, now, r.timezone);
    if (next) {
      await query(`UPDATE routines SET active = true, "nextRunAt" = $2, "resumeOnRestore" = false, "updatedAt" = $3 WHERE id = $1 AND NOT active`, [r.id, next, now]);
      await wake(r.id, next);
    }
    await query(`UPDATE sticks_given_routines SET stood_down = false WHERE routine_id = $1`, [r.id]);
  }
}
