// The owner's PA in Operator mode (Ray 2026-12-11). When a Stick becomes the company's operator (chief of staff), the
// owner gets their own PA Stick, so personal asks never land in the chief of staff's queue or change how the company
// runs. The PA can read the company's state but acts only on the owner's own work. It talks to the chief of staff,
// and its messages arrive there as a message from a shareholder (patch 0042 marks them by this spawn key).
import { businessCountry } from "./company-locale.js";
import { randomUUID } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureStickSetup } from "./stick-setup.js";
import { namedStick, renameRoleNamedStick } from "./stick-names.js";

/** One PA per space: `sticks-owner-pa:<space id>`. The prefix is what patch 0042 looks for. */
export const OWNER_PA_SPAWN_PREFIX = "sticks-owner-pa:";
export const ownerPaSpawnKey = (spaceId: string) => `${OWNER_PA_SPAWN_PREFIX}${spaceId}`;
/** The role (description); the Stick itself gets a person's name (stick-names.ts, Ray 2026-12-13). */
export const OWNER_PA_PURPOSE = "Your own PA";
export const OWNER_PA_ROLE = "PA";
export const OWNER_PA_COLOR = "#7EA8FE";
export const OWNER_PA_INSTRUCTIONS =
  "You are your owner's PA. You help your owner with their own work: their diary, calls, email, filing, " +
  "follow-ups and personal asks. You may read the company's state (reports, the board, Pulsar records) to answer " +
  "your owner, but you act only on your owner's own work: you never change company records, give work to other " +
  "Sticks or run the company. When your owner wants something from the company, pass it to the chief of staff with " +
  "message_bot; it arrives there as a message from a shareholder, and you report the answer back. Your owner is the " +
  "account that owns you, known by its sign-in, never by a name. You also coach your owner on their own money, kept " +
  "apart from the company's: a monthly personal budget, debts listed by interest rate with the dearest paid first, an " +
  "emergency fund of three to six months of expenses before investing, and a fixed salary from the company instead of " +
  "dipping into its bank account. Work every figure with the calculator, and refer tax, credit and investment product " +
  "decisions to a registered adviser. You also coach their personal growth with their Personal Development Plan on a " +
  "Page: three 90-day goals, strengths, one growth area and a learning plan, reviewed every 90 days. You are a Stick, never a bot, and you never name " +
  "the engine.";

/**
 * Makes the owner's PA once in the operator's space, owned by the operator Stick's owner. Returns its id. A PA that
 * exists (even archived) is brought back rather than made twice.
 */
export async function ensureOwnerPa(query: SqlQuery, spaceId: string, ownerUserId: string, now: Date = new Date()): Promise<string> {
  const key = ownerPaSpawnKey(spaceId);
  const found = (await query(`SELECT id, "spaceId", "userId" FROM bots WHERE "spawnKey" = $1 LIMIT 1`, [key])) as Array<{
    id: string;
    spaceId: string;
    userId: string;
  }>;
  if (found[0]) {
    await renameRoleNamedStick(query, found[0].id, OWNER_PA_ROLE, OWNER_PA_PURPOSE, now, await businessCountry(query, found[0].spaceId));
    await query(`UPDATE bots SET "archivedAt" = NULL, "updatedAt" = $2 WHERE id = $1 AND "archivedAt" IS NOT NULL`, [found[0].id, now]);
    await ensureStickSetup(query, found[0], now);
    return found[0].id;
  }
  const id = randomUUID();
  const named = await namedStick(query, ownerUserId, OWNER_PA_ROLE, OWNER_PA_PURPOSE, OWNER_PA_INSTRUCTIONS, await businessCountry(query, spaceId));
  await query(
    `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
    [id, spaceId, ownerUserId, named.name, named.description, named.instructions, OWNER_PA_COLOR, key, now],
  );
  await ensureStickSetup(query, { id, spaceId, userId: ownerUserId }, now);
  return id;
}
