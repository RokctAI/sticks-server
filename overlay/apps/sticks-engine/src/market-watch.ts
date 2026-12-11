// The market-watch Stick in Operator mode (Ray 2026-12-11: "a stick when we running on operator mode, this stick from
// time to time it check the state of the market"). The owner is assumed not to know how a successful business watches
// its market, so nothing here asks the owner to set it up: turning Operator on makes the Stick, gives it a weekly
// rhythm and decides what it watches. It checks the market on two triggers:
//   1. A fixed rhythm: every Monday 06:30 local, before the weekly review (07:00) and the morning brief (07:30), so its
//      findings reach both the same morning.
//   2. When performance moves: the chief of staff already reads the numbers in the brief and the review (no extra
//      turn), and when revenue moves 15% or more against the same point last month, or a scorecard number turns Behind
//      or Off track, it asks this Stick for an extra check. The Stick runs at most one extra check every 3 days.
// It never acts on the company; it reports to the chief of staff, who decides and puts the market in the brief.
import { randomUUID } from "node:crypto";

import { nextCronDate } from "../../../packages/core/src/routines/schedule.ts";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureStickSetup } from "./stick-setup.js";

/** One market-watch Stick per space: `sticks-market-watch:<space id>`. */
export const MARKET_WATCH_SPAWN_PREFIX = "sticks-market-watch:";
export const marketWatchSpawnKey = (spaceId: string) => `${MARKET_WATCH_SPAWN_PREFIX}${spaceId}`;
export const MARKET_WATCH_NAME = "Market watch";
export const MARKET_WATCH_COLOR = "#F4B860";

/** Sent by the chief of staff when performance moves; the Stick recognises it. */
export const MARKET_CHECK_ASK = "Market check:";
/** The thresholds the chief of staff uses. Defaults the owner never has to set. */
export const REVENUE_MOVE_PERCENT = 15;
export const EXTRA_CHECK_GAP_DAYS = 3;

export const MARKET_WATCH_INSTRUCTIONS = [
  "You are the company's market watch. Successful companies keep an eye on their market so they are never surprised;",
  "the owner may not know how to do that, so you decide what to watch and you keep the rhythm yourself.",
  "Learn the business first from Pulsar and the plan (what it sells, to whom, where, its main suppliers and costs) and",
  "keep a short list in your memory under 'What I watch': customers' demand, competitors (prices, new offers, openings",
  "and closings), suppliers and input prices, the economy that touches this business (interest rate, fuel, exchange",
  "rate, load shedding or other outages), and rules or tenders in its sector. Refresh that list each quarter.",
  "When you check the market, read public sources only (news, official statistics, competitors' public pages and",
  "prices), and keep only what could change a decision. Compare with your last check in memory under 'Market notes'.",
  "Report to the chief of staff with message_bot: at most five lines, each a fact with its source and date, what it",
  "means for this business, and one proposed action where there is one. If nothing changed that matters, send one line",
  "saying so. Save the check under 'Market notes' with today's date.",
  `When the chief of staff sends '${MARKET_CHECK_ASK}' with a figure that moved, look for the market reason behind it`,
  `(is it the market, or is it us?) and answer the same way. Run at most one such extra check every ${EXTRA_CHECK_GAP_DAYS}`,
  "days: if your last check is newer, answer from it.",
  "You never contact customers, competitors or suppliers, change company records, give work to other Sticks, buy",
  "anything, or run the company. You are a Stick, never a bot, and you never name the engine.",
].join(" ");

export const MARKET_WATCH_ROUTINE = "Market check";
/** Mondays, 06:30 local: before the weekly review (07:00) and the morning brief (07:30). */
export const MARKET_WATCH_CRON = "30 6 * * 1";
export const MARKET_WATCH_PROMPT =
  "Weekly market check. Check what you watch (your 'What I watch' list; make it first if it is empty), compare with " +
  "your last 'Market notes', and report to the chief of staff as your instructions say.";

/** The line the chief of staff's brief and review use to trigger an extra check. Pure; tested. */
export function marketTriggerLine(): string {
  return [
    `Market: include the market watch's latest report in one or two lines. If revenue moved ${REVENUE_MOVE_PERCENT}% or more`,
    "against the same point last month, or a scorecard number turned Behind or Off track, send the Market watch Stick",
    `'${MARKET_CHECK_ASK}' with the figure and what moved, and add its answer when it comes.`,
  ].join(" ");
}

/** Makes the market-watch Stick once in the space, owned by the operator's owner. An archived one is brought back. */
export async function ensureMarketWatchStick(query: SqlQuery, spaceId: string, ownerUserId: string, now: Date = new Date()): Promise<string> {
  const key = marketWatchSpawnKey(spaceId);
  const found = (await query(`SELECT id, "spaceId", "userId" FROM bots WHERE "spawnKey" = $1 LIMIT 1`, [key])) as Array<{
    id: string;
    spaceId: string;
    userId: string;
  }>;
  if (found[0]) {
    await query(`UPDATE bots SET "archivedAt" = NULL, "updatedAt" = $2 WHERE id = $1 AND "archivedAt" IS NOT NULL`, [found[0].id, now]);
    await ensureStickSetup(query, found[0], now);
    return found[0].id;
  }
  const id = randomUUID();
  await query(
    `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
    [id, spaceId, ownerUserId, MARKET_WATCH_NAME, "Keeps an eye on the market", MARKET_WATCH_INSTRUCTIONS, MARKET_WATCH_COLOR, key, now],
  );
  await ensureStickSetup(query, { id, spaceId, userId: ownerUserId }, now);
  return id;
}

/**
 * Gives every live market-watch Stick its weekly check once. A routine that exists (even paused) is left alone.
 * Returns how many were added.
 */
export async function ensureMarketWatchRoutine(
  query: SqlQuery,
  timezone: string,
  wake: (routineId: string, at: Date) => Promise<unknown>,
  now: Date = new Date(),
): Promise<number> {
  const sticks = (await query(
    `SELECT id, "spaceId", "userId" FROM bots WHERE "spawnKey" LIKE $1 AND "archivedAt" IS NULL`,
    [`${MARKET_WATCH_SPAWN_PREFIX}%`],
  )) as Array<{ id: string; spaceId: string; userId: string }>;
  let added = 0;
  for (const s of sticks) {
    const existing = (await query(`SELECT id FROM routines WHERE "botId" = $1 AND name = $2 LIMIT 1`, [s.id, MARKET_WATCH_ROUTINE])) as unknown[];
    if (existing.length) continue;
    const next = nextCronDate(MARKET_WATCH_CRON, now, timezone);
    const id = randomUUID();
    await query(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, "nextRunAt", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, false, $9, $10, $10)`,
      [id, s.spaceId, s.id, s.userId, MARKET_WATCH_ROUTINE, MARKET_WATCH_PROMPT, [MARKET_WATCH_CRON], timezone, next, now],
    );
    await wake(id, next);
    added++;
  }
  return added;
}
