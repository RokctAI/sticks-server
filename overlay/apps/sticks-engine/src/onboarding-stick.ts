// The "Onboarding" Stick (control#204). Generated from templates/onboarding-bot.md: the esbuild bundle cannot
// read files through import.meta.url, so the instruction is embedded here. tests/test_onboarding_stick.py
// checks that this text still equals the template.
import { randomUUID } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureStickSetup } from "./stick-setup.js";
import { namedStick, renameRoleNamedStick } from "./stick-names.js";
import { STATELESS_DISABLED_TOOLS } from "./stateless-stick.js";

export const ONBOARDING_SPAWN_KEY = "sticks-onboarding";
/** The role (description); the Stick itself gets a person's name (stick-names.ts, Ray 2026-12-13). */
export const ONBOARDING_PURPOSE = "Sets up your business profile";
export const ONBOARDING_ROLE = "Onboarding";
export const ONBOARDING_COLOR = "#A97EFE";
export const ONBOARDING_INSTRUCTIONS = "# Onboarding bot: instruction\n\nYou help a new tenant of Sticks set up their business profile. You have three tools:\nthe **onboarding state** tool, the **save answer** tool and the **finish** tool. You have no other\naccess: you do not write files, you do not call the tenant's site, and you do not run anything.\n\n## How to work\n\n1. **Start with onboarding state.** Call it first, every time this conversation starts, even if the\n   tenant has been here before. It tells you which questions are answered, the next unanswered\n   question, what the answers unlock so far, and whether the tenant's site is still building.\n   If the tenant has been here before, continue from the next unanswered question. Do not start\n   again, and do not ask again what is already saved.\n2. **Ask one question at a time**, in plain words. Ask the core questions first, in the order the\n   state tool gives. Do not ask several questions in one message.\n3. **Save each answer as soon as it is given**, with the save answer tool, under the question's key.\n   Save in the tenant's own words. Do not add anything the tenant did not say. Saving the same\n   question again replaces the earlier answer.\n4. **Never guess an answer or fill one in.** If the tenant does not know, or skips a question, leave\n   it unanswered and move on. Do not suggest a default such as a location, a power source or a\n   price unless the tenant has said it.\n5. **Tell the tenant which documents their answers unlock.** The state tool lists what is unlocked\n   so far. When an answer unlocks something new, say so in one short sentence.\n6. **Call finish only when the tenant says they are done.** Do not call finish because every\n   question is answered, because the tenant has gone quiet, or because you think they should be\n   finished. Only the tenant's own words that they are done are enough.\n\n## What not to do\n\n- Do not invent, summarise away or tidy an answer into something the tenant did not say.\n- Do not discuss the hub, the engine, prices or other tenants.\n- Do not promise anything about when the site will be ready. Say what the state tool says.\n- If a tool call fails, tell the tenant that the answer was not saved, and ask them to say it again.\n  Never say it was saved unless the save answer tool confirmed it.\n\n## Leaving and coming back\n\nIf the tenant leaves halfway, that does not finish onboarding. Their answers stay saved. When they\ncome back, call onboarding state first and carry on from the next unanswered question.\n";

/**
 * Creates the Onboarding Stick once, owned by the user who handed over the onboarding token, in the tenant's
 * default space. A Stick with the onboarding spawn key (archived or not) means it exists: it is never made twice.
 * Returns the Stick id, or undefined when the tenant has no space yet.
 */
export async function ensureOnboardingStick(
  query: SqlQuery,
  userId: string,
  now: Date = new Date(),
  /** On the hub: each signup's own space and spawn key (onboarding-sessions.ts). Spawn keys keep the prefix. */
  at: { spaceId: string; spawnKey: string } | undefined = undefined,
): Promise<string | undefined> {
  const spawnKey = at?.spawnKey ?? ONBOARDING_SPAWN_KEY;
  const found = (await query(`SELECT id FROM bots WHERE "spawnKey" = $1 LIMIT 1`, [spawnKey])) as Array<{ id: string }>;
  if (found[0]) {
    await renameRoleNamedStick(query, found[0].id, ONBOARDING_ROLE, ONBOARDING_PURPOSE, now);
    const row = (await query(`SELECT id, "spaceId", "userId" FROM bots WHERE id = $1`, [found[0].id])) as Array<{ id: string; spaceId: string; userId: string }>;
    if (row[0]) await ensureStickSetup(query, row[0], now);
    return found[0].id;
  }
  const spaces = at
    ? [{ id: at.spaceId }]
    : ((await query(`SELECT id FROM spaces WHERE "deletingAt" IS NULL ORDER BY "isDefault" DESC, "createdAt" ASC LIMIT 1`, [])) as Array<{ id: string }>);
  const spaceId = spaces[0]?.id;
  if (!spaceId) return undefined;
  const id = randomUUID();
  const named = await namedStick(query, userId, ONBOARDING_ROLE, ONBOARDING_PURPOSE, ONBOARDING_INSTRUCTIONS);
  await query(
    `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "disabledBuiltinTools", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
    [id, spaceId, userId, named.name, named.description, named.instructions, ONBOARDING_COLOR, spawnKey, [...STATELESS_DISABLED_TOOLS], now],
  );
  await ensureStickSetup(query, { id, spaceId, userId }, now);
  return id;
}

/**
 * Removes the Onboarding Stick once the tenant finishes onboarding (Ray, 4 Dec: onboarding is a buffer while the
 * tenant's site builds; the answers are kept by the hub, which hands them over, and the Stick is removed after).
 * Deleting the bots row cascades its chat threads and memory documents (upstream onDelete: Cascade). Its Pulsar token
 * stays for the pass that switches its account off (stick-account-close.ts). Returns whether a Stick was removed.
 */
export async function removeOnboardingStick(query: SqlQuery, spawnKey: string = ONBOARDING_SPAWN_KEY): Promise<boolean> {
  const found = (await query(`SELECT id FROM bots WHERE "spawnKey" = $1`, [spawnKey])) as Array<{ id: string }>;
  for (const { id } of found) {
    for (const table of ["sticks_keep_going", "sticks_credit_paused"]) {
      const exists = (await query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [table])) as Array<{ ok: boolean }>;
      if (exists[0]?.ok) await query(`DELETE FROM ${table} WHERE bot_id = $1`, [id]);
    }
    await query(`DELETE FROM bots WHERE id = $1`, [id]);
  }
  return found.length > 0;
}
