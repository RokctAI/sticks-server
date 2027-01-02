// The senior chief of staff tells the platform's owner, once, that a new business of theirs is there and its whole team is
// ready (Ray 2026-12-26: "Yes, and add the news"): the business's name and who is on the team, in one message with fixed
// words, so it takes no model turn and no credits. A business that isn't ready a day after its owner was first there gets
// one message that says what is missing, and the good news once everybody is there.
//
// Only a business that the platform's owner runs: their chief of staff works there, or they came in from the platform
// address, which only opens the businesses on their own list (platform-callers.ts). Where a Stick of somebody else
// stands, nothing is said, so a customer's business never comes up. Businesses that were there before this came in are
// noted at the first look and never told. It is written only in the senior chief's own chat, which only its owner reads.
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { hiringKind } from "./hiring.js";
import { PLATFORM_CALLERS_TABLE_SQL } from "./platform-callers.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { presetTeam } from "./preset-team-list.js";
import { PRESET_MADE_TABLE_SQL, presetMemberId } from "./preset-teams.js";
import { ensureTable } from "./pulsar-link.js";
import type { Lead } from "./tender-asks.js";
import { ensureTenantsTable } from "./tenants.js";

export const NEW_BUSINESS_NEWS_EVERY_MS = 5 * 60_000;
/** How long a new business may take before its owner hears what is missing. */
export const NOT_READY_AFTER_MS = 24 * 60 * 60_000;

/** told: "" (not yet), "missing", "ready", or "before" for a business that was there already. */
export const NEW_BUSINESS_NEWS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_new_business_news (
  org_id text PRIMARY KEY,
  since timestamptz NOT NULL DEFAULT now(),
  told text NOT NULL DEFAULT ''
)`;
/** The row that says the first look was made. */
const FIRST_LOOK = "first-look";

export type NewBusinessNewsDeps = {
  query: SqlQuery;
  /** The company's name in its own Pulsar, or "" when that can't be asked now. */
  businessName: (org: string) => Promise<string>;
  postNote: (stick: Lead, text: string) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
};

type Stick = { id: string; userId: string; name: string; description: string | null; spawnKey: string | null; parentBotId: string | null; archived: boolean; works: boolean };
type Business = { tenant: string; org: string; space: string; space_name: string; owner: string; since: Date | string | null; told: string | null };
export type TeamState = { ready: Array<{ name: string; role: string }>; missing: string[] };

const line = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 80);
/** A role inside a sentence: "Dev lead" becomes "dev lead", "HR" stays. */
const inSentence = (role: string) => (/^\p{Lu}\p{Ll}/u.test(role) ? role[0]!.toLowerCase() + role.slice(1) : role);
const roleOf = (s: Pick<Stick, "description">) => inSentence(line((s.description ?? "").split("\n")[0]!));
const listed = (parts: string[]) => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);

export function readyNote(business: string, team: TeamState["ready"]): string {
  if (team.length === 1) return `${business} is set up and its chief of staff, ${team[0]!.name}, is ready.`;
  return `${business} is set up and its whole team is ready: ${listed(team.map((s) => `${s.name} (${s.role})`))}.`;
}
export function missingNote(business: string, missing: string[]): string {
  return `${business} was added a day ago and its team isn't complete yet. Still missing: ${listed(missing.map((r) => `the ${r}`))}. I'll tell you here when everybody is ready.`;
}

/**
 * Who of the team stands ready and who is missing: the chief of staff, and the members planned for this business. A
 * member that was made and that the owner took off since is not missing. Undefined: nothing to say about this business.
 */
export function teamState(business: Pick<Business, "tenant" | "space" | "owner">, sticks: Stick[], made: Set<string>): TeamState | undefined {
  // Somebody else's Sticks, or a sign-up chat that still runs as a person of its own.
  if (sticks.some((s) => s.userId.toLowerCase() !== business.owner)) return undefined;
  const chiefs = sticks.filter((s) => !s.parentBotId && hiringKind(s) === "chief");
  const chief = chiefs.find((s) => !s.archived);
  if (!chief && chiefs.length) return undefined; // the owner put it away
  const state: TeamState = { ready: [], missing: [] };
  if (chief?.works) state.ready.push({ name: line(chief.name), role: roleOf(chief) });
  else state.missing.push("chief of staff");
  for (const m of presetTeam(business.tenant)?.members ?? []) {
    const stick = sticks.find((s) => s.id === presetMemberId(business.space, m.key));
    if (!made.has(m.key) || (stick && !stick.archived && !stick.works)) state.missing.push(inSentence(m.role));
    else if (stick && !stick.archived) state.ready.push({ name: line(stick.name), role: roleOf(stick) });
  }
  return state;
}

const ownerEmail = (env: NodeJS.ProcessEnv = process.env) => (env.HUB_ADMIN_EMAIL ?? "").trim().toLowerCase();

/** The senior chief of staff of the platform's owner: whose chat the platform's own news goes to. */
export async function seniorChiefOfOwner(query: SqlQuery, env?: NodeJS.ProcessEnv): Promise<Lead | undefined> {
  const owner = ownerEmail(env);
  if (!owner.includes("@")) return undefined;
  await ensureTenantsTable(query);
  // The hub's own Administrator has this email on their row (pulsar-session.ts userIdentity); a sign-in by email has it in the id.
  const [senior] = (await query(
    `SELECT b.id, b."spaceId", b."userId" FROM bots b JOIN "user" u ON u.id = b."userId" JOIN spaces s ON s.id = b."spaceId"
       JOIN sticks_tenants t ON t.org_id = s."organizationId"
      WHERE b."spawnKey" = $1 AND b."archivedAt" IS NULL AND t.platform
        AND (lower(u.email) = $2 OR lower(u.id) = lower(t.user_prefix) || '/' || $2 OR (t.legacy AND lower(u.id) = $2)) LIMIT 1`,
    [SENIOR_CHIEF_SPAWN_KEY, owner],
  )) as Lead[];
  return senior;
}

/** One look; answers how many messages it wrote. */
export async function newBusinessNewsPass(deps: NewBusinessNewsDeps): Promise<number> {
  const { query } = deps;
  const now = deps.now?.() ?? new Date();
  await ensureTenantsTable(query);
  for (const table of [NEW_BUSINESS_NEWS_TABLE_SQL, PRESET_MADE_TABLE_SQL, PLATFORM_CALLERS_TABLE_SQL]) await ensureTable(query, table);
  await query(
    `WITH first AS (INSERT INTO sticks_new_business_news (org_id, told) VALUES ($1, 'before') ON CONFLICT DO NOTHING RETURNING 1)
     INSERT INTO sticks_new_business_news (org_id, told) SELECT org_id, 'before' FROM sticks_tenants WHERE EXISTS (SELECT 1 FROM first) ON CONFLICT DO NOTHING`,
    [FIRST_LOOK],
  );
  const owner = ownerEmail(deps.env);
  const senior = await seniorChiefOfOwner(query, deps.env);
  if (!senior) return 0;
  const businesses = (await query(
    `SELECT * FROM (
       SELECT t.tenant, t.org_id AS org, t.space_id AS space, s.name AS space_name, n.since, n.told,
              CASE WHEN t.legacy THEN $1 ELSE lower(t.user_prefix) || '/' || $1 END AS owner
         FROM sticks_tenants t JOIN spaces s ON s.id = t.space_id LEFT JOIN sticks_new_business_news n ON n.org_id = t.org_id
        WHERE NOT t.platform AND COALESCE(n.told, '') NOT IN ('before', 'ready')) x
      WHERE EXISTS (SELECT 1 FROM sticks_platform_caller p WHERE lower(p.user_id) = x.owner)
         OR EXISTS (SELECT 1 FROM bots b WHERE b."spaceId" = x.space AND lower(b."userId") = x.owner)`,
    [owner],
  )) as Business[];
  let written = 0;
  for (const b of businesses) {
    // The day counts from when the business was first seen to be this person's.
    if (b.since === null) await query(`INSERT INTO sticks_new_business_news (org_id, since) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [b.org, now]);
    const sticks = (await query(
      `SELECT b.id, b."userId", b.name, b.description, b."spawnKey", b."parentBotId", b."archivedAt" IS NOT NULL AS archived,
              b."computerId" IS NOT NULL AND EXISTS (SELECT 1 FROM threads t WHERE t."botId" = b.id) AS works
         FROM bots b WHERE b."spaceId" = $1 ORDER BY b."createdAt" ASC, b.id ASC`,
      [b.space],
    )) as Stick[];
    const made = ((await query(`SELECT key FROM sticks_preset_made WHERE space_id = $1`, [b.space])) as Array<{ key: string }>).map((r) => r.key);
    const state = teamState(b, sticks, new Set(made));
    if (!state) continue;
    const told = b.told ?? "";
    const next = !state.missing.length ? "ready" : told === "" && b.since !== null && now.getTime() - new Date(b.since).getTime() >= NOT_READY_AFTER_MS ? "missing" : undefined;
    if (!next) continue;
    const name = line((await deps.businessName(b.org)) || b.space_name);
    // Taken before it is written, so it can't come twice; given back when it could not be written.
    const mine = (await query(`UPDATE sticks_new_business_news SET told = $2 WHERE org_id = $1 AND told = $3 RETURNING org_id`, [b.org, next, told])) as unknown[];
    if (!mine.length) continue;
    try {
      await deps.postNote(senior, next === "ready" ? readyNote(name, state.ready) : missingNote(name, state.missing));
      written++;
    } catch (error) {
      await query(`UPDATE sticks_new_business_news SET told = $2 WHERE org_id = $1`, [b.org, told]);
      throw error;
    }
  }
  return written;
}
