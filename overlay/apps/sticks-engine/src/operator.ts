// Operator mode (Ray 2026-12-09): on Team and Ultra plans a tenant can make its lead Stick the company's operator.
// An operator Stick still has an owner, but its morning brief goes to the shareholders and is about how the business
// is performing. The hub decides which plans allow it (feature "operator"); the tenant picks the Stick and lists the
// shareholders (name and email) through POST /internal/operator. When the plan stops allowing it, the brief goes back
// to the owner. Shareholders are reached by email from the tenant's own connected mailbox (never our platform email).

import { readSitePlan } from "./features.js";
import { ensureMarketWatchStick, marketTriggerLine } from "./market-watch.js";
import { ensureOwnerPa } from "./owner-pa.js";
import { BRIEF_NAME, briefPrompt, leadSticks, type BriefAudience } from "./lead-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export const OPERATOR_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_operator (
  space_id text PRIMARY KEY,
  bot_id text NOT NULL,
  shareholders jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

/**
 * The hub's own Pulsar site (Ray 2026-12-10: "always allow feature for hub"): STICKS_HUB_SITE, else the host of
 * STICKS_HUB_URL. The platform itself may be run by a Stick, so the hub skips the plan check.
 */
export function hubSite(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const named = env.STICKS_HUB_SITE?.trim().toLowerCase();
  if (named) return named;
  try {
    return env.STICKS_HUB_URL ? new URL(env.STICKS_HUB_URL).hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** Operator is allowed on the hub always, and elsewhere when the plan's "operator" switch is on. */
export async function operatorAllowed(query: SqlQuery, site: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const hub = hubSite(env);
  if (hub && site.toLowerCase() === hub) return true;
  return (await readSitePlan(query, site)).features.operator;
}

export type Shareholder = { name: string; email: string };
export class OperatorError extends Error {}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Keeps well-formed shareholders, one per email. Pure; tested. */
export function parseShareholders(v: unknown): Shareholder[] {
  if (!Array.isArray(v)) throw new OperatorError("shareholders must be a list");
  const seen = new Map<string, Shareholder>();
  for (const x of v) {
    const name = typeof x?.name === "string" ? x.name.trim().slice(0, 120) : "";
    const email = typeof x?.email === "string" ? x.email.trim().toLowerCase() : "";
    if (!name || !EMAIL.test(email)) throw new OperatorError("each shareholder needs a name and an email");
    seen.set(email, { name, email });
  }
  return [...seen.values()];
}

/** Makes a Stick its space's operator, or clears it when botId is null. */
export async function saveOperator(query: SqlQuery, spaceId: string, botId: string | null, shareholders: unknown): Promise<void> {
  await query(OPERATOR_TABLE_SQL, []);
  if (botId === null) {
    await query(`DELETE FROM sticks_operator WHERE space_id = $1`, [spaceId]);
    return;
  }
  const list = parseShareholders(shareholders);
  if (!list.length) throw new OperatorError("an operator Stick needs at least one shareholder");
  await query(
    `INSERT INTO sticks_operator (space_id, bot_id, shareholders) VALUES ($1, $2, $3)
     ON CONFLICT (space_id) DO UPDATE SET bot_id = EXCLUDED.bot_id, shareholders = EXCLUDED.shareholders, updated_at = now()`,
    [spaceId, botId, JSON.stringify(list)],
  );
  // Turning Operator on gives the owner their own PA (Ray 2026-12-11), owned by the operator Stick's owner.
  const owner = (await query(`SELECT "userId" FROM bots WHERE id = $1 LIMIT 1`, [botId])) as Array<{ userId: string }>;
  if (owner[0]) {
    await ensureOwnerPa(query, spaceId, owner[0].userId);
    // ...and a market-watch Stick with its own rhythm and triggers (market-watch.ts, Ray 2026-12-11).
    await ensureMarketWatchStick(query, spaceId, owner[0].userId);
  }
}

/** The space's operator Stick and shareholders, if one is set. */
export async function readOperator(query: SqlQuery, spaceId: string): Promise<{ botId: string; shareholders: Shareholder[] } | undefined> {
  await query(OPERATOR_TABLE_SQL, []);
  const rows = (await query(`SELECT bot_id, shareholders FROM sticks_operator WHERE space_id = $1`, [spaceId])) as Array<{ bot_id: string; shareholders: Shareholder[] }>;
  return rows[0] ? { botId: rows[0].bot_id, shareholders: rows[0].shareholders } : undefined;
}

/** The shareholder brief with who it goes to and how. */
export function shareholderBriefPrompt(shareholders: Shareholder[]): string {
  const to = shareholders.map((s) => `${s.name} <${s.email}>`).join(", ");
  return `${briefPrompt("shareholders")} ${marketTriggerLine()} Send it as one email to the shareholders (${to}) from the owner's connected mailbox; if no mailbox is connected, post it to the owner and say the shareholders could not be reached.`;
}

/**
 * Points each lead Stick's brief at the right audience: shareholders when the Stick is its space's operator and the
 * plan allows it, else the owner. Only a brief whose prompt is still one we wrote is changed, so an owner's own edit
 * stays. Returns how many briefs changed.
 */
export async function syncBriefAudience(query: SqlQuery, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  await query(OPERATOR_TABLE_SQL, []);
  const ops = (await query(`SELECT o.space_id, o.bot_id, o.shareholders, t.site FROM sticks_operator o LEFT JOIN sticks_tenants t ON t.space_id = o.space_id`, [])) as Array<{
    space_id: string; bot_id: string; shareholders: Shareholder[]; site: string | null;
  }>;
  const bySpace = new Map(ops.map((o) => [o.space_id, o]));
  let changed = 0;
  for (const lead of await leadSticks(query)) {
    const op = bySpace.get(lead.spaceId);
    let audience: BriefAudience = "owner";
    if (op && op.bot_id === lead.id && (await operatorAllowed(query, op.site ?? "", env))) audience = "shareholders";
    const want = audience === "shareholders" ? shareholderBriefPrompt(op!.shareholders) : briefPrompt("owner");
    const rows = (await query(`SELECT id, prompt FROM routines WHERE "botId" = $1 AND name = $2 LIMIT 1`, [lead.id, BRIEF_NAME])) as Array<{ id: string; prompt: string }>;
    const row = rows[0];
    if (!row || row.prompt === want) continue;
    const ours = row.prompt === briefPrompt("owner") || row.prompt.startsWith(briefPrompt("shareholders"));
    if (!ours) continue;
    await query(`UPDATE routines SET prompt = $1, "updatedAt" = now() WHERE id = $2`, [want, row.id]);
    changed++;
  }
  return changed;
}
