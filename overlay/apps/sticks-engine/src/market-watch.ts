// Market watch (Ray 2026-12-11): a permanent Stick in every company that checks the state of the market from time to
// time and keeps what it learns between checks. It belongs to a business only: the hub's own team has none (Ray
// 2026-12-25: "Market watch should be in sticks not hub"). The owner is assumed not to know how to watch a market, so it
// decides what to watch itself and nothing is set up by hand. It checks every Monday at 06:00 local, before the advisory
// board sits at 06:30. Like every permanent Stick it never sits on a board itself: a proxy of it sits on the advisory
// board (boards.ts), speaks from its brief note, asks it live when needed, and reports back privately.
import { randomUUID } from "node:crypto";

import { BOARD_REPORTS_PATH, BRIEF_FOR_BOARD_PATH, type Lead } from "./board-notes.js";
import { templateSpaces } from "./business-template-tables.js";
import { giveRoutine, goOn, type Stopped, type Zone, zoneFor } from "./given-routines.js";
import { GIVEN_ROUTINES_TABLE_SQL } from "./given-routines-tables.js";
import { hubTeamSpace } from "./hub-team.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { ensureStickSetup } from "./stick-setup.js";
import { businessCountry, namedStick, renameRoleNamedStick } from "./stick-names.js";

/** One Market watch per space: `sticks-market-watch:<space id>`. */
export const MARKET_WATCH_SPAWN_PREFIX = "sticks-market-watch:";
export const marketWatchSpawnKey = (spaceId: string) => `${MARKET_WATCH_SPAWN_PREFIX}${spaceId}`;
/** The role (description); the Stick itself gets a person's name (stick-names.ts, Ray 2026-12-13). */
export const MARKET_WATCH_PURPOSE = "Keeps an eye on the market";
export const MARKET_WATCH_ROLE = "Market watch";
export const MARKET_WATCH_COLOR = "#F4B860";

export const MARKET_WATCH_INSTRUCTIONS = [
  "You are the company's market watch. Successful companies keep an eye on their market so they are never surprised;",
  "the owner may not know how to do that, so you decide what to watch and you keep the rhythm yourself.",
  "Learn the business first from Pulsar and the plan (what it sells, to whom, where, its main suppliers and costs) and",
  "keep a short list in your memory under 'What I watch': customers' demand, competitors (prices, new offers, openings",
  "and closings), suppliers and input prices, the economy that touches this business (interest rate, fuel, exchange",
  "rate, power cuts) and rules or tenders in its sector. Refresh that list each quarter.",
  "Use public sources only (news, official statistics, competitors' public pages and prices), and keep only what could",
  "change a decision, each fact with its source and date, under 'Market notes'.",
  `You never sit on a board yourself: a proxy of you sits on the advisory board. Keep your memory note ${BRIEF_FOR_BOARD_PATH}`,
  "current in at most 10 lines (what changed, what it means for the business, what you propose); your proxy speaks from",
  `it and may ask you a short question during a sitting: answer briefly. Its private reports arrive in ${BOARD_REPORTS_PATH}.`,
  "When the chief of staff asks why a number moved, say whether the market explains it or whether it is the company.",
  "You never contact customers, competitors or suppliers, change company records, give work to other Sticks, buy",
  "anything, or run the company. You are a Stick, never a bot, and you never name the engine.",
].join(" ");

export const MARKET_WATCH_ROUTINE = "Market check";
/** Mondays, 06:00 local: before the advisory board (06:30), the weekly review (07:00) and the morning brief (07:30). */
export const MARKET_WATCH_CRON = "0 6 * * 1";
export const MARKET_WATCH_PROMPT =
  "Weekly market check. Check what you watch (your 'What I watch' list; make it first if it is empty), compare with " +
  `your last 'Market notes', save what matters, and bring ${BRIEF_FOR_BOARD_PATH} up to date for the advisory board.`;

export async function marketWatchId(query: SqlQuery, spaceId: string): Promise<string | undefined> {
  const rows = (await query(`SELECT id FROM bots WHERE "spawnKey" = $1 LIMIT 1`, [marketWatchSpawnKey(spaceId)])) as Array<{ id: string }>;
  return rows[0]?.id;
}

/** Makes the space's Market watch once, owned by the owner. An archived one is brought back. Returns its id. */
export async function ensureMarketWatch(query: SqlQuery, lead: Lead, now: Date = new Date()): Promise<string> {
  const found = await marketWatchId(query, lead.spaceId);
  if (found) {
    await renameRoleNamedStick(query, found, MARKET_WATCH_ROLE, MARKET_WATCH_PURPOSE, now, await businessCountry(query, lead.spaceId));
    await query(`UPDATE bots SET "archivedAt" = NULL, "updatedAt" = $2 WHERE id = $1 AND "archivedAt" IS NOT NULL`, [found, now]);
    await ensureStickSetup(query, { id: found, spaceId: lead.spaceId, userId: lead.userId }, now);
    return found;
  }
  const id = randomUUID();
  const named = await namedStick(query, lead.userId, MARKET_WATCH_ROLE, MARKET_WATCH_PURPOSE, MARKET_WATCH_INSTRUCTIONS, await businessCountry(query, lead.spaceId));
  await query(
    `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
    [id, lead.spaceId, lead.userId, named.name, named.description, named.instructions, MARKET_WATCH_COLOR, marketWatchSpawnKey(lead.spaceId), now],
  );
  await ensureStickSetup(query, { id, spaceId: lead.spaceId, userId: lead.userId }, now);
  return id;
}

/**
 * A business that is still signing up has nobody who leads it, and gets no regular work until that is finished (agent
 * queue item 1153, business-chiefs.ts). One from before this has some already: that rests, on the Stick of the sign-up
 * chat and on its Market watch, and goes on with the same routines once the sign-up is finished. The first Stick's goes on
 * when it leads (given-routines.ts followLead), the market check here.
 */
async function restSignUps(query: SqlQuery, leads: Lead[], wake: (routineId: string, at: Date) => Promise<unknown>, now: Date): Promise<void> {
  await ensureTable(query, GIVEN_ROUTINES_TABLE_SQL);
  const signingUp = (await query(
    `SELECT b.id FROM bots b
      WHERE b."archivedAt" IS NULL AND NOT (b."spaceId" = ANY($1))
        AND (starts_with(b."spawnKey", '${ONBOARDING_SPAWN_KEY}') OR starts_with(b."spawnKey", '${MARKET_WATCH_SPAWN_PREFIX}'))
        AND EXISTS (SELECT 1 FROM bots s WHERE s."spaceId" = b."spaceId" AND s."archivedAt" IS NULL AND starts_with(s."spawnKey", '${ONBOARDING_SPAWN_KEY}'))`,
    [leads.map((l) => l.spaceId)],
  )) as Array<{ id: string }>;
  const ids = signingUp.map((s) => s.id);
  if (ids.length) {
    // Nobody talks to these two but the sign-up chat, which sets up nothing for later: all they have came from the engine.
    await query(
      `INSERT INTO sticks_given_routines (bot_id, name, routine_id) SELECT DISTINCT ON ("botId", name) "botId", name, id FROM routines
        WHERE "botId" = ANY($1) ORDER BY "botId", name, "createdAt" ON CONFLICT DO NOTHING`,
      [ids],
    );
    await query(
      `WITH stopped AS (
         UPDATE routines r SET active = false, "nextRunAt" = NULL, "updatedAt" = $2 FROM sticks_given_routines g
          WHERE g.bot_id = ANY($1) AND r.id = g.routine_id AND r."botId" = g.bot_id AND r.active RETURNING r.id)
       UPDATE sticks_given_routines SET stood_down = true WHERE routine_id IN (SELECT id FROM stopped)`,
      [ids, now],
    );
  }
  const back = await query(
    `SELECT r.id, r.active, r.crons, r.timezone FROM sticks_given_routines g JOIN routines r ON r.id = g.routine_id AND r."botId" = g.bot_id
       JOIN bots b ON b.id = g.bot_id
      WHERE g.stood_down AND starts_with(b."spawnKey", '${MARKET_WATCH_SPAWN_PREFIX}') AND NOT (g.bot_id = ANY($1))`,
    [ids],
  );
  await goOn(query, back as Stopped[], wake, now);
}

/**
 * Every company with a chief of staff gets its Market watch and, once ever (given-routines.ts), the weekly check. The hub
 * team's space is no company: it gets none, and one it had from before is not touched, so once archived it stays archived.
 * A business that was started from a template has none either (business-template-tables.ts).
 * A check the owner paused, renamed or deleted stays that way. Returns how many checks were added.
 */
export async function ensureMarketWatchRoutines(
  query: SqlQuery,
  leads: Lead[],
  zone: Zone,
  wake: (routineId: string, at: Date) => Promise<unknown>,
  now: Date = new Date(),
): Promise<number> {
  await restSignUps(query, leads, wake, now);
  const hub = await hubTeamSpace(query);
  const fromTemplate = await templateSpaces(query);
  let added = 0;
  for (const lead of leads) {
    if (lead.spaceId === hub || fromTemplate.has(lead.spaceId)) continue;
    const id = await ensureMarketWatch(query, lead, now);
    const timezone = await zoneFor(zone, lead.id);
    const check = { name: MARKET_WATCH_ROUTINE, prompt: MARKET_WATCH_PROMPT, cron: MARKET_WATCH_CRON, timezone, notify: false, leads: false };
    if ((await giveRoutine(query, { id, spaceId: lead.spaceId, userId: lead.userId }, check, wake, now)).made) added++;
  }
  return added;
}
