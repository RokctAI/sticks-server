// The chief of staff of a business that never had the onboarding chat (Ray 2026-12-25, on Supacharge, Cortex Agency and
// Polaris: "Yes, set them up"). A business that signs up gets its chief from that chat (onboarding-sessions.ts). His own
// businesses are made by the hub without it (RokctAI/control own_businesses.py), so they stood on his home with no Stick,
// and the app opens another business only by a tap on one of its Sticks.
//
// Made at the platform owner's sign-in to that business, which his home does by itself for every business on his list, and
// owned by him: he works in all of them from that one sign-in (Ray 2026-12-19), so its asks and briefs have to reach him
// there. Never for anybody else, never where a Stick stands or ever stood (an archived one counts), and never while the
// business is in its onboarding chat, whose Stick becomes the chief. It asks the questions of that chat itself, on the
// owner's word (plan-answers.ts), and tells the owner so in the note that meetings wait for them (onboarding-gate.ts).
import { COMPANY_TEMPLATES_PATH } from "./company-templates.js";
import { fillDefaultCompanyHours } from "./duty.js";
import {
  CHIEF_OF_STAFF_SPAWN_KEY,
  chiefInstructions,
  ensureOnboardingTable,
  giveCompanyTemplates,
  NEW_BUSINESS_CHIEF_INSTRUCTIONS,
} from "./onboarding-sessions.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { presetTeam } from "./preset-team-list.js";
import { ensurePresetTeam, fixedId } from "./preset-teams.js";
import { namedStick } from "./stick-names.js";
import { ensureStickSetup } from "./stick-setup.js";
import type { Tenant } from "./tenants.js";

/** The role (description), as the app words it for a chief hired there. */
export const CHIEF_ROLE = "Chief of staff";
export const CHIEF_PURPOSE = "Keeps the team and the work on track with you";
export const CHIEF_COLOR = "#2F8FBF";

/** Whether this Pulsar user is the platform's own administrator (HUB_ADMIN_EMAIL, as in pulsar-session.ts). */
export function isPlatformOwner(user: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const owner = (env.HUB_ADMIN_EMAIL ?? "").trim().toLowerCase();
  return owner.includes("@") && user.trim().toLowerCase() === owner;
}

/** One chief for each space, so two sign-ins at the same moment make the same one. */
export function newBusinessChiefId(spaceId: string): string {
  return fixedId(`sticks-new-business-chief:${spaceId}`);
}

/**
 * The Sticks of a business of the platform owner's own: its chief of staff, and the team that was planned for it
 * (preset-team-list.ts), under that chief. A chief that came from the onboarding chat gets none.
 */
export async function ensureNewBusinessTeam(
  query: SqlQuery,
  business: Pick<Tenant, "tenant" | "orgId" | "spaceId">,
  ownerUserId: string,
  now: Date = new Date(),
): Promise<void> {
  await ensureNewBusinessChief(query, business, ownerUserId, now);
  if (!presetTeam(business.tenant)) return;
  const chief = (await query(`SELECT id, "userId" FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [newBusinessChiefId(business.spaceId)])) as Array<{ id: string; userId: string }>;
  if (chief[0]) await ensurePresetTeam(query, business, chief[0], now);
}

/** Makes the business's chief of staff when it has none coming; answers its id, or undefined when nothing was made. */
export async function ensureNewBusinessChief(
  query: SqlQuery,
  business: Pick<Tenant, "tenant" | "orgId" | "spaceId">,
  ownerUserId: string,
  now: Date = new Date(),
): Promise<string | undefined> {
  const any = (await query(`SELECT 1 FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE s."organizationId" = $1 LIMIT 1`, [business.orgId])) as unknown[];
  if (any.length) {
    // Made at an earlier sign-in that stopped halfway: it still gets what it missed.
    const own = (await query(
      `SELECT b.id, b."userId", (b."computerId" IS NULL OR NOT EXISTS (SELECT 1 FROM threads t WHERE t."botId" = b.id)) AS bare,
              (b."archivedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM memory_documents m WHERE m."botId" = b.id AND m.path = $2)) AS unfinished
         FROM bots b WHERE b.id = $1`,
      [newBusinessChiefId(business.spaceId), COMPANY_TEMPLATES_PATH],
    )) as Array<{ id: string; userId: string; bare: boolean; unfinished: boolean }>;
    if (!own[0]) return undefined;
    const stick = { id: own[0].id, spaceId: business.spaceId, userId: own[0].userId };
    if (own[0].bare) await ensureStickSetup(query, stick, now);
    if (own[0].unfinished) await finishChief(query, business.tenant, stick, now);
    return undefined;
  }
  await ensureOnboardingTable(query);
  const chatting = (await query(`SELECT 1 FROM sticks_onboarding_sessions WHERE org_id = $1 OR tenant = $2 LIMIT 1`, [business.orgId, business.tenant])) as unknown[];
  if (chatting.length) return undefined;
  const team = presetTeam(business.tenant);
  const stick = { id: newBusinessChiefId(business.spaceId), spaceId: business.spaceId, userId: ownerUserId };
  const named = await namedStick(query, ownerUserId, CHIEF_ROLE, CHIEF_PURPOSE, team ? chiefInstructions(team.chief, team.ownHours) : NEW_BUSINESS_CHIEF_INSTRUCTIONS);
  const made = (await query(
    `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [stick.id, stick.spaceId, stick.userId, named.name, named.description, named.instructions, CHIEF_COLOR, `${CHIEF_OF_STAFF_SPAWN_KEY}:${stick.id}`, now],
  )) as unknown[];
  // Its chat and computer come first: a Stick without them breaks the whole team list.
  await ensureStickSetup(query, stick, now);
  if (!made.length) return undefined;
  await finishChief(query, business.tenant, stick, now);
  return stick.id;
}

/** The business's working week, then the company templates. The templates come last: while they are missing, the next
 * sign-in does this again, and once they stand the hours are the owner's alone. */
async function finishChief(query: SqlQuery, tenant: string, stick: { id: string; spaceId: string; userId: string }, now: Date): Promise<void> {
  // A team that keeps its own hours is always on, so there are no company hours to follow.
  if (!presetTeam(tenant)?.ownHours) await fillDefaultCompanyHours(query, stick.id);
  await giveCompanyTemplates(query, stick, now);
}
