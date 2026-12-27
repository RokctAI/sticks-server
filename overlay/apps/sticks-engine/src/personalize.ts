// Personalise your first Stick (Ray 2026-12-09). Every tenant gets a Stick made for it (the onboarding Stick kept
// as chief of staff, onboarding-sessions.ts) and the hub gets its Lead (hub-lead-stick.ts). When the owner first
// meets it, the Stick invites them to make it theirs: its name, its look, its role focus and how it replies. The
// owner picks the way: change it by hand in the Stick's settings, or let the Stick ask a few questions in chat and
// apply the answers itself with upstream's update_bot (the Stick's own settings; nothing new for the app).
//
// The invite is a one-shot routine (like the morning brief in lead-stick.ts), so the Stick writes it in its own
// words, in the owner's language. The guide block in its instructions says how to run the questions later.
import { randomUUID } from "node:crypto";

import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";

/** The routine's name; also how it is found again, so the invite is offered once per Stick, ever. */
export const PERSONALIZE_NAME = "Personalise me";
export const ONCE_CRON = "@once";
/** A short wait, so a Stick just made (or just finished onboarding) is ready first. */
const DELAY_MS = 30_000;

const GUIDE_START = "<!-- sticks-personalize:start -->";
const GUIDE_END = "<!-- sticks-personalize:end -->";

export const PERSONALIZE_GUIDE =
  `${GUIDE_START}\n` +
  "Personalising you: your owner may make you their own, either by hand in your Settings or by asking you. When they ask you, ask a few short questions, one at a time, and skip any they " +
  "do not care about: the name they want to call you; your look (a colour, or a photo they attach); the role you " +
  "should focus on (for example sales, admin, finance or operations); and how you should reply (short or detailed, " +
  "formal or relaxed). Then say back in one short list what you will change, and once they agree, apply it with " +
  "update_bot: name, color (or use_attached_image for a photo), description for the role, and add their reply style " +
  "and role focus to your instructions without removing anything already there. The voice you speak with is chosen " +
  "for all Sticks in the app's Settings, under Voice: point them there if they ask. Never claim a change you did " +
  "not make with update_bot. Keep what you write down about it in English.\n" +
  GUIDE_END;

/** The routine's prompt: one short invite, in the owner's language, changing nothing yet. */
export const PERSONALIZE_PROMPT = [
  "Write one short, warm message to your owner inviting them to make you their own: your name, your look, the role",
  "you focus on and how you reply. Offer both ways in plain words: they can change it by hand in your Settings, or just say so and you will ask a few quick questions and set it up yourself.",
  "Write in the language your owner has used with you so far (English if you have not talked yet). Change nothing",
  "now, ask no question beyond this offer, and never call yourself a bot.",
].join(" ");

/** Adds the guide to a Stick's instructions once; instructions that already have it come back unchanged. */
export function withGuide(instructions: string | null | undefined): string {
  const text = instructions ?? "";
  if (text.includes(GUIDE_START)) return text;
  return text.trim() ? `${text.trimEnd()}\n\n${PERSONALIZE_GUIDE}` : PERSONALIZE_GUIDE;
}

/** The Sticks made for an owner: the hub's Lead and each tenant's chief of staff, while not archived. */
async function firstSticks(query: SqlQuery): Promise<Array<{ id: string; spaceId: string; userId: string; instructions: string | null }>> {
  return (await query(
    `SELECT id, "spaceId", "userId", instructions FROM bots
     WHERE "archivedAt" IS NULL AND ("spawnKey" = $1 OR "spawnKey" LIKE 'chief-of-staff:%')`,
    [LEAD_SPAWN_KEY],
  )) as Array<{ id: string; spaceId: string; userId: string; instructions: string | null }>;
}

/**
 * Gives each Stick made for an owner the personalise guide and, once ever, the invite. Returns how many invites were
 * queued. A routine of that name (run, paused or renamed back) means it was offered, so it never comes again.
 */
export async function ensurePersonalizeOffer(
  query: SqlQuery,
  timezone: string,
  wake: (routineId: string, at: Date) => Promise<unknown>,
  now: Date = new Date(),
): Promise<number> {
  let queued = 0;
  for (const stick of await firstSticks(query)) {
    const guided = withGuide(stick.instructions);
    if (guided !== (stick.instructions ?? "")) {
      await query(`UPDATE bots SET instructions = $2, "updatedAt" = $3 WHERE id = $1`, [stick.id, guided, now]);
    }
    const offered = (await query(`SELECT id FROM routines WHERE "botId" = $1 AND name = $2 LIMIT 1`, [stick.id, PERSONALIZE_NAME])) as unknown[];
    if (offered.length) continue;
    const id = randomUUID();
    const at = new Date(now.getTime() + DELAY_MS);
    await query(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, "nextRunAt", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true, $9, $10, $10)`,
      [id, stick.spaceId, stick.id, stick.userId, PERSONALIZE_NAME, PERSONALIZE_PROMPT, [ONCE_CRON], timezone, at, now],
    );
    await wake(id, at);
    queued++;
  }
  return queued;
}
