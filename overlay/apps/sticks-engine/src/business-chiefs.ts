// The chief of staff of each business, for what belongs to one business and may show only once: its tenders, grants and
// other opportunities (Ray 2026-12-23: "Let a chief of that business show its own while senior chief shows none").
//
// leadSticks() (lead-stick.ts) answers one Stick per engine space, and that is not the same thing: the hub's organization
// has two spaces on one Pulsar site, the business Sticks Platforms and the hub team's own space (hub-team.ts). Both leads
// asked the same Pulsar for the same picks, so the hub's lead and the senior chief of staff each brought every tender.
//
// The chief is found in the business's own space only (sticks_tenants.space_id): its chief of staff, or, in a business
// that never had one, the first Stick its owner made. The senior chief of staff is never a business's chief, and neither
// is a Stick that the platform made for another job (Market watch, a board member, a personal assistant). A business
// with nobody left is not in the answer: its opportunities wait until it has a chief.
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { hiringKind } from "./hiring.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import type { Lead } from "./tender-asks.js";
import { ensureTenantsTable } from "./tenants.js";

/** A business's chief, with the business's organization in the engine. */
export type BusinessChief = Lead & { org: string };

/** What says who leads. */
export type Rank = { spawnKey: string | null; description: string | null; parentBotId: string | null };
type Row = BusinessChief & Rank;

/** The chief among one business's Sticks, the oldest first. Pure; tested. */
export function chiefAmong<T extends Rank>(team: readonly T[]): T | undefined {
  // A chief of staff made by another Stick is an ordinary Stick (hiring.ts, reporting lines).
  const own = team.filter((s) => !s.parentBotId && s.spawnKey !== SENIOR_CHIEF_SPAWN_KEY);
  return own.find((s) => hiringKind(s) === "chief") ?? own.find((s) => !s.spawnKey);
}

/**
 * Who leads one engine space, its Sticks the oldest first (lead-stick.ts, plan-editor.ts): the senior chief of staff in
 * the hub team's space, else the business's chief as above. Nobody else: once the chief is archived, the Market watch, a
 * board member or the owner's PA never leads for being the oldest one left (agent queue item 1152). Nor does the Stick of
 * the sign-up chat, until the sign-up is finished and it becomes the chief: who stopped halfway had a brief every weekday
 * and a market check every week, for nobody (agent queue item 1153). Pure; tested.
 */
export function leadAmong<T extends Rank>(team: readonly T[]): T | undefined {
  return team.find((s) => s.spawnKey === SENIOR_CHIEF_SPAWN_KEY) ?? chiefAmong(team);
}

export async function businessChiefs(query: SqlQuery): Promise<BusinessChief[]> {
  await ensureTenantsTable(query);
  // An organization that is not a registered tenant (an engine with one tenant and no name for it) has its spaces as before.
  const rows = (await query(
    `SELECT b.id, b."spaceId", b."userId", b."spawnKey", b.description, b."parentBotId", s."organizationId" AS org
       FROM bots b JOIN spaces s ON s.id = b."spaceId" LEFT JOIN sticks_tenants t ON t.org_id = s."organizationId"
      WHERE b."archivedAt" IS NULL AND (t.org_id IS NULL OR t.space_id = b."spaceId")
      ORDER BY b."createdAt" ASC, b.id ASC`,
    [],
  )) as Row[];
  const bySpace = new Map<string, Row[]>();
  for (const r of rows) bySpace.set(r.spaceId, [...(bySpace.get(r.spaceId) ?? []), r]);
  return [...bySpace.values()].flatMap((team) => {
    const chief = chiefAmong(team);
    return chief ? [{ id: chief.id, spaceId: chief.spaceId, userId: chief.userId, org: chief.org }] : [];
  });
}
