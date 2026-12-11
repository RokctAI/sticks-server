// Waiting on replies (idea borrowed from Inbox Zero's reply tracking; our own code). Each space's lead Stick gets a
// weekday routine once the owner has connected Gmail: it lists emails the owner sent 3 to 14 days ago that nobody
// answered (gmail_awaiting_reply) and offers a short, polite follow-up for the ones that matter. Follow-ups are
// drafted and raised as one ask; nothing is sent without the owner's yes.
import { randomUUID } from "node:crypto";

import { nextCronDate } from "../../../packages/core/src/routines/schedule.ts";
import { leadSticks } from "./lead-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export const FOLLOW_UP_NAME = "Waiting on replies";
/** Weekdays, 10:00 local: after the morning brief, when people are at their desks. */
export const FOLLOW_UP_CRON = "0 10 * * 1-5";

export const FOLLOW_UP_PROMPT = [
  "Waiting on replies. Call gmail_awaiting_reply to find emails the owner sent 3 to 14 days ago that nobody answered.",
  "Skip anything that needs no answer (thank-yous, receipts, mail to the owner's own team, newsletters the owner sent)",
  "and anything you already offered a follow-up for (check your memory under 'Follow-ups offered').",
  "For the rest that matter (quotes, invoices, tenders, proposals, questions to customers or suppliers), draft a short",
  "polite follow-up in the owner's voice as a reply in the same thread, and raise them together as one ask so the",
  "owner only taps yes for each. Save what you offered under 'Follow-ups offered'. If nothing needs a follow-up, say",
  "nothing. Never send without the owner's yes.",
].join(" ");

/**
 * Gives each space's lead Stick the follow-up routine once the owner (the Stick's user) has connected Gmail.
 * A routine of that name that already exists (even paused by the owner) is left alone.
 */
export async function ensureFollowUpWatch(
  query: SqlQuery,
  timezone: string,
  wake: (routineId: string, at: Date) => Promise<unknown>,
  now: Date = new Date(),
): Promise<number> {
  let added = 0;
  for (const lead of await leadSticks(query)) {
    const gmail = (await query(
      `SELECT id FROM connections WHERE "spaceId" = $1 AND "userId" = $2 AND provider = 'gmail' AND status = 'connected' LIMIT 1`,
      [lead.spaceId, lead.userId],
    )) as unknown[];
    if (!gmail.length) continue;
    const existing = (await query(`SELECT id FROM routines WHERE "botId" = $1 AND name = $2 LIMIT 1`, [lead.id, FOLLOW_UP_NAME])) as unknown[];
    if (existing.length) continue;
    const next = nextCronDate(FOLLOW_UP_CRON, now, timezone);
    const id = randomUUID();
    await query(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, "nextRunAt", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, false, $9, $10, $10)`,
      [id, lead.spaceId, lead.id, lead.userId, FOLLOW_UP_NAME, FOLLOW_UP_PROMPT, [FOLLOW_UP_CRON], timezone, next, now],
    );
    await wake(id, next);
    added++;
  }
  return added;
}
