// The weekly review (Ray 2026-12-11: "run my business like big corporates", proposal page item 2). Successful companies
// check a few numbers against their goals every week. Each space's lead Stick (the chief of staff) gets a Monday
// routine: refresh this week's scorecard (KPI records with week_of = this Monday) and the quarter's goals (Strategic
// Objective progress and status) from Pulsar, chase the Sticks whose numbers are behind, then send the owner one short
// note with at most three decisions. When no goals cover today it proposes the next quarter's three goals as an ask.
// The Goals page in the app reads what this keeps (productivity tenant.api.get_goals_board). Plan records are written
// only by the chief of staff and each write still asks the owner (plan-editor.ts).
import { randomUUID } from "node:crypto";

import { nextCronDate } from "../../../packages/core/src/routines/schedule.ts";
import { leadSticks } from "./lead-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export const REVIEW_NAME = "Weekly review";
/** Mondays, 07:00 local: before the morning brief at 07:30. */
export const REVIEW_CRON = "0 7 * * 1";

export const REVIEW_PROMPT = [
  "Weekly review. You lead the team, so you run the company's week the way successful companies do.",
  "Steps 1 and 2 read Pulsar. If Pulsar is not connected, leave them out without comment and do steps 3 and 4 from",
  "the team board instead: what finished this week, what is late or stuck, and who owns it.",
  "1. Scorecard: for each area the business has (sales, money, customers, people, and any other the plan names),",
  "keep three to six numbers that show whether the quarter's goals will be met. Read this week's value of each from",
  "Pulsar only (never work a number out yourself) and record it as a KPI with week_of set to this Monday, its area,",
  "current_value, aim and owner_stick (the Stick whose role owns it). Pulsar sets the status (On track, Behind or",
  "Off track) from the value and aim when both are numbers; give a status only when the value is words.",
  "2. Goals: for each Strategic Objective whose period covers today, update progress (0 to 100), status and a",
  "one-line progress_note from Pulsar. If none covers today, propose the next quarter's three goals (each with a",
  "target, a period_start and a period_end three months apart) to the owner as one ask, and write them only after",
  "the owner's yes.",
  "3. Chase: message each Stick whose number is Behind or Off track, or whose board work is late or stuck, ask what",
  "it will do this week, and help it.",
  "4. Note to the owner: one short message with what went well, what is behind and what you are doing about it, and",
  "at most three decisions that need the owner, each one line with what you propose, so the owner only taps yes.",
  "If nothing needs the owner, say so in one line. Every plan record you change asks the owner first.",
  "Never send, pay, sign or delete anything from this review: ask first.",
].join(" ");

/**
 * The wording reviews were made with before 18 Dec 2026, when the review assumed Pulsar was always connected.
 * A review still on exactly this text gets the current wording; one the owner edited is left alone.
 */
const PULSAR_ONLY_PROMPT = [
  "Weekly review. You lead the team, so you run the company's week the way successful companies do.",
  "1. Scorecard: for each area the business has (sales, money, customers, people, and any other the plan names),",
  "keep three to six numbers that show whether the quarter's goals will be met. Read this week's value of each from",
  "Pulsar only (never work a number out yourself) and record it as a KPI with week_of set to this Monday, its area,",
  "current_value, aim and owner_stick (the Stick whose role owns it). Pulsar sets the status (On track, Behind or",
  "Off track) from the value and aim when both are numbers; give a status only when the value is words.",
  "2. Goals: for each Strategic Objective whose period covers today, update progress (0 to 100), status and a",
  "one-line progress_note from Pulsar. If none covers today, propose the next quarter's three goals (each with a",
  "target, a period_start and a period_end three months apart) to the owner as one ask, and write them only after",
  "the owner's yes.",
  "3. Chase: message each Stick whose number is Behind or Off track, ask what it will do this week, and help it.",
  "4. Note to the owner: one short message with what went well, what is behind and what you are doing about it, and",
  "at most three decisions that need the owner, each one line with what you propose, so the owner only taps yes.",
  "If nothing needs the owner, say so in one line. Every plan record you change asks the owner first.",
  "Never send, pay, sign or delete anything from this review: ask first.",
].join(" ");

/**
 * Gives each space's lead Stick the weekly review once. Returns how many routines were added. A Stick that already has
 * a routine of that name (active or paused by the owner) keeps it, so turning it off sticks; only an unedited review
 * on the old Pulsar-only wording is brought up to date.
 */
export async function ensureWeeklyReview(
  query: SqlQuery,
  timezone: string,
  wake: (routineId: string, at: Date) => Promise<unknown>,
  now: Date = new Date(),
): Promise<number> {
  let added = 0;
  for (const lead of await leadSticks(query)) {
    const existing = (await query(`SELECT id FROM routines WHERE "botId" = $1 AND name = $2 LIMIT 1`, [lead.id, REVIEW_NAME])) as Array<{ id: string }>;
    if (existing.length) {
      await query(`UPDATE routines SET prompt = $2 WHERE id = $1 AND prompt = $3`, [existing[0]!.id, REVIEW_PROMPT, PULSAR_ONLY_PROMPT]);
      continue;
    }
    const next = nextCronDate(REVIEW_CRON, now, timezone);
    const id = randomUUID();
    await query(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, "nextRunAt", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true, $9, $10, $10)`,
      [id, lead.spaceId, lead.id, lead.userId, REVIEW_NAME, REVIEW_PROMPT, [REVIEW_CRON], timezone, next, now],
    );
    await wake(id, next);
    added++;
  }
  return added;
}
