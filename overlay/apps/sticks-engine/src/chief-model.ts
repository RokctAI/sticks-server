// Every chief of staff works on Everyday, not on Auto (Ray 2026-12-27: "Ethan is on auto but all chief of staffs need to
// be on everyday"): the senior one in the hub, the one a business gets when it signs up, and one an owner hired, new and
// existing. Other Sticks stay on Auto.
//
// Everyday is given once ever and that is written down, as the regular work is (given-routines.ts). So a model a person
// picks afterwards stays, Auto too. A chief that already has a model of its own keeps it. Where the owner connected a
// model of their own, the chief goes on with that one.
//
// The model is the second of STICKS_AUTO_MODELS (cheapest first), which the app calls Everyday.
//
// STICKS_CHIEFS_ON_EVERYDAY says where: "hub" (when unset) is the platform's own organization, which pays no credits;
// tenant names beside it, with commas, add businesses, such as the owner's own that have no limit; "all" is every
// business, whose credits it uses far faster than the cheapest model does; "off" is nowhere.
import { isHubOrg } from "./credits-wrap-up.js";
import { CHIEF_MODELS_TABLE_SQL } from "./chief-model-tables.js";
import { effectiveKind } from "./hiring.js";
import type { AutoTier } from "./model-chooser.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { ensureTenantsTable } from "./tenants.js";

export type ChiefsOnEveryday = { all: boolean; hub: boolean; tenants: readonly string[] };

/** Reads STICKS_CHIEFS_ON_EVERYDAY. A word that is no tenant's name matches nobody: never a business's credits by a typo. */
export function chiefsOnEveryday(raw: string | undefined): ChiefsOnEveryday {
  const words = (raw?.trim() || "hub").split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
  if (words.includes("off")) return { all: false, hub: false, tenants: [] };
  const all = words.includes("all");
  return { all, hub: all || words.includes("hub"), tenants: words.filter((w) => w !== "all" && w !== "hub") };
}

/** Everyday among the Auto models: the one after the cheapest. */
export const everydayModel = (tiers: readonly AutoTier[]): AutoTier | undefined => tiers[1];

type Row = { id: string; spawnKey: string | null; description: string | null; parentBotId: string | null; org: string; tenant: string | null; connected: boolean };

/** Gives Everyday to the chiefs of staff that never had it. Answers their ids. */
export async function putChiefsOnEveryday(query: SqlQuery, everyday: AutoTier | undefined, where: ChiefsOnEveryday, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  if (!everyday || !(where.hub || where.tenants.length)) return [];
  await ensureTable(query, CHIEF_MODELS_TABLE_SQL);
  await ensureTenantsTable(query);
  const rows = (await query(
    `SELECT b.id, b."spawnKey", b.description, b."parentBotId", s."organizationId" AS org, t.tenant,
            (EXISTS (SELECT 1 FROM user_model_credentials c WHERE c."userId" = b."userId")
             OR EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = b."spaceId" AND m."userId" = b."userId"
                          AND m."organizationModelConnectionId" IS NOT NULL)) AS connected
       FROM bots b JOIN spaces s ON s.id = b."spaceId" LEFT JOIN sticks_tenants t ON t.org_id = s."organizationId"
      WHERE b."archivedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM sticks_chief_models g WHERE g.bot_id = b.id)`,
    [],
  )) as Row[];
  const hub = new Map<string, boolean>();
  const given: string[] = [];
  for (const r of rows) {
    // A chief of staff that another Stick made is an ordinary Stick (hiring.ts).
    if (effectiveKind(r, undefined) !== "chief") continue;
    if (!hub.has(r.org)) hub.set(r.org, await isHubOrg(query, r.org, env));
    // In the hub Ray asked for it by name, whatever is connected there.
    if (hub.get(r.org) ? !where.hub : r.connected || !(where.all || where.tenants.includes(r.tenant?.toLowerCase() ?? ""))) continue;
    // The note and the model in one statement: never one without the other, and once when two looks run together.
    const put = (await query(
      `WITH had AS (SELECT "modelId" FROM bots WHERE id = $1 FOR UPDATE),
            noted AS (INSERT INTO sticks_chief_models (bot_id, model) SELECT $1, CASE WHEN had."modelId" IS NULL THEN $2 || '/' || $3 END FROM had
                      ON CONFLICT DO NOTHING RETURNING model)
       UPDATE bots SET "modelProvider" = $2, "modelId" = $3, "updatedAt" = now() FROM noted WHERE bots.id = $1 AND noted.model IS NOT NULL RETURNING bots.id`,
      [r.id, everyday.provider, everyday.id],
    )) as unknown[];
    if (put.length) given.push(r.id);
  }
  return given;
}
