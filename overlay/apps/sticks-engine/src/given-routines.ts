// Regular work the engine gives a Stick by itself: the morning brief, the weekly review, the team's meetings, the market
// check and the invite to personalise a Stick (agent queue item 1149). Each is given once ever and that is written down.
// Before, a pass every 15 minutes looked whether a routine of that name was there and made one when it was not. So what
// an owner had deleted came back, what they had renamed got a second one beside it, and the invite, which upstream
// deletes once it has run, came again. Who wants a deleted one back asks the Stick for it, like any other regular work.
import { randomUUID } from "node:crypto";

import type { Lead } from "./board-notes.js";
import { GIVEN_ROUTINES_TABLE_SQL } from "./given-routines-tables.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

export type Gift = {
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  next: Date;
  /** Whether a run of it tells the person. */
  notify: boolean;
  /** It goes with leading the team: taken off the Stick that led before, it is not given to the next one either. */
  leads: boolean;
};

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
  if (before.given) return before.id ? { made: false, id: before.id } : { made: false };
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
  // The note and the routine in one statement: never one without the other, and one pass only when two run at once.
  const made = (await query(
    `WITH given AS (INSERT INTO sticks_given_routines (bot_id, name, routine_id) VALUES ($3, $5, $1) ON CONFLICT DO NOTHING RETURNING 1)
     INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, "nextRunAt", "createdAt", "updatedAt")
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, true, $11, $9, $10, $10 FROM given RETURNING id`,
    [id, stick.spaceId, stick.id, stick.userId, gift.name, gift.prompt, [gift.cron], gift.timezone, gift.next, now, gift.notify],
  )) as unknown[];
  if (!made.length) return { made: false };
  // Same as upstream's routine create: queue its first wake-up, so it runs without waiting for a restart.
  await wake(id, gift.next);
  return { made: true, id };
}
