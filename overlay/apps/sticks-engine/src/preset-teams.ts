// Makes the Sticks of a team that was planned for a business (preset-team-list.ts; Ray 2026-12-20: "some sticks come set like
// in cortex"). A business without a team there starts with its chief of staff alone.
//
// Made under the chief of staff that new-business-chief.ts gives the platform owner's own businesses, never anywhere
// else. Each member is made once and remembered, so one that the owner archives or deletes doesn't come back, and a
// member added to a plan later joins a team that stands already.
//
// Not made here, because each is the owner's own step: running the business as its operator (operator.ts, which also
// brings the owner's PA) and limits for buying and paying without asking (approval-limits.ts). Until then all of that asks.
import { createHash } from "node:crypto";
import { DutyStore } from "./duty.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { CHIEF_WORDS_NOW, type PresetMember, presetSpawnKey, presetTeam } from "./preset-team-list.js";
import { ensureTable } from "./pulsar-link.js";
import { businessCountry, namedStick } from "./stick-names.js";
import { ensureStickSetup } from "./stick-setup.js";
import type { Tenant } from "./tenants.js";

export const PRESET_MADE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_preset_made (
  space_id text NOT NULL,
  key text NOT NULL,
  bot_id text NOT NULL,
  made_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_id, key)
)`;

/** The same id each time for the same words, so two sign-ins at the same moment make one Stick. */
export function fixedId(words: string): string {
  const h = createHash("sha256").update(words).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export const presetMemberId = (spaceId: string, key: string): string => fixedId(`sticks-preset-team:${spaceId}:${key}`);

export type Member = Pick<PresetMember, "key" | "role" | "purpose" | "color" | "instructions">;

/** One Stick of a team that comes ready, with its chat and computer. Under the chief when the Stick it reports to is gone. */
export async function makeMember(
  query: SqlQuery,
  stick: { id: string; spaceId: string; userId: string },
  m: Member,
  spawnKey: string,
  above: string,
  chiefId: string,
  now: Date,
): Promise<void> {
  const named = await namedStick(query, stick.userId, m.role, m.purpose, m.instructions, await businessCountry(query, stick.spaceId));
  await query(
    `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "parentBotId", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE((SELECT id FROM bots WHERE id = $9), $10), $11, $11) ON CONFLICT DO NOTHING`,
    [stick.id, stick.spaceId, stick.userId, named.name, named.description, named.instructions, m.color, spawnKey, above, chiefId, now],
  );
  await ensureStickSetup(query, stick, now);
}

/** Makes the planned members that were never made, under this chief of staff; answers how many. */
export async function ensurePresetTeam(
  query: SqlQuery,
  business: Pick<Tenant, "tenant" | "spaceId">,
  chief: { id: string; userId: string },
  now: Date = new Date(),
): Promise<number> {
  const team = presetTeam(business.tenant);
  if (!team) return 0;
  // Ours alone is changed: what the owner wrote there since stays.
  for (const [was, words, only] of CHIEF_WORDS_NOW)
    if (!only || only === business.tenant) await query(`UPDATE bots SET instructions = replace(instructions, $2, $3), "updatedAt" = $4 WHERE id = $1 AND position($2 in instructions) > 0`, [chief.id, was, words, now]);
  await ensureTable(query, PRESET_MADE_TABLE_SQL);
  const had = new Set(((await query(`SELECT key FROM sticks_preset_made WHERE space_id = $1`, [business.spaceId])) as Array<{ key: string }>).map((r) => r.key));
  const duty = new DutyStore(query);
  let made = 0;
  for (const m of team.members) {
    if (had.has(m.key)) continue;
    const stick = { id: presetMemberId(business.spaceId, m.key), spaceId: business.spaceId, userId: chief.userId };
    const above = m.reportsTo ? presetMemberId(business.spaceId, m.reportsTo) : chief.id;
    await makeMember(query, stick, m, presetSpawnKey(business.tenant, m.key, business.spaceId), above, chief.id, now);
    if (team.ownHours) await duty.setAlwaysOn(stick.id);
    await query(`INSERT INTO sticks_preset_made (space_id, key, bot_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [business.spaceId, m.key, stick.id]);
    made++;
  }
  return made;
}
