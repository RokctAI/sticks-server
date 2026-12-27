// Wrap up before the credits run out (Ray 2026-12-17, "Taking your way"). It replaces running on credit as the
// default; running on credit stays, as Sticks Platforms' decision per tenant in the hub.
//   1. Wrap up. When the tenant has used WRAP_UP_PERCENT of the period's credits (default 90), or what is left is less
//      than two of its big runs (the 90th percentile of its own runs in the last 30 days), each run gets one note
//      after its next batch of tool calls (patch 0071): finish the step you are on, write a short note of where you
//      got to, which tells the owner, and stop. Keep-going does not push the Stick on and its routines wait; the
//      Stick is recorded as paused (reason credits_wrap_up), so the renewal wakes it in the same chat, from its note.
//   2. Stop at a safe point. At zero a run stops before its next model call, never inside a step: the engine asks
//      for no more credits once the balance is spent, and never adds more to a run's block than is left
//      (credits-run-hook.ts). The pause and the wake after the renewal are the existing ones (pulsar-credits.ts).
//   3. Run on credit. The hub's wallet can let a turn finish past zero, up to 1% of the plan's grant (queue item 49,
//      Ray 2026-12-13). That is now Sticks Platforms' decision per tenant (Ray 2026-12-17: "We should decide we giving
//      credit or not"): the hub answers run_on_credit: true in /credits/balance for a tenant it lets run on credit,
//      and only then do Sticks neither wrap up nor stop at zero. Off unless the hub says so.
// Why 90 and two big runs: the low warning already shows at 80% used (Ray 2026-12-01, "warning at 20% left"), plan
// grants are not set yet, and the engine has no usage history to go on until it runs. So the percent is a setting
// (STICKS_CREDITS_WRAP_UP_PERCENT) and the tenant's own run sizes move the point earlier when its runs are big.
import { ensureTenantsTable, HUB_TENANT } from "./tenants.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export const WRAP_UP_PERCENT_DEFAULT = 90;
/** Wrap up while fewer than this many of the tenant's big runs are left. */
export const BIG_RUNS_LEFT = 2;
/** A tenant needs this many settled runs in the window before its run sizes count. */
export const MIN_RUNS_FOR_SIZE = 10;
export const RUN_SIZE_DAYS = 30;

/** The percent from the environment, or the default. Anything outside 50 to 99 reads as the default. */
export function wrapUpPercent(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 50 && n <= 99 ? n : WRAP_UP_PERCENT_DEFAULT;
}

/**
 * True when Sticks should wrap up. Pure; tested. used_percent comes from Pulsar's /credits/balance; a spent balance
 * always wraps up. Nothing known (Pulsar did not say): never.
 */
export function wrapUpDue(a: { usedPercent?: number | undefined; balanceMicros?: number | undefined; bigRunMicros?: number | undefined; percent: number }): boolean {
  if (typeof a.balanceMicros === "number" && a.balanceMicros <= 0) return true;
  if (typeof a.usedPercent === "number" && a.usedPercent >= a.percent) return true;
  return typeof a.balanceMicros === "number" && typeof a.bigRunMicros === "number" && a.bigRunMicros > 0 && a.balanceMicros < BIG_RUNS_LEFT * a.bigRunMicros;
}

/** The note a run gets once, after its next tool calls. */
export const WRAP_UP_NOTE =
  "[Automated message from Sticks, not from your owner] " +
  "Your owner's credits for this period are nearly used up. Finish the step you are on, then start nothing new. " +
    "Reply now with a short note for your owner: what you finished, where you got to, and what is left to do next. " +
  "Then stop. When the credits renew you carry on from that note.";

/** What the renewal tells a Stick that wrapped up (the text of its follow-up run). */
export const WRAP_UP_RESUME = "Credits have renewed. Read the note you left when you wrapped up and carry on from where you got to.";

/**
 * Whether Sticks Platforms lets this tenant run on credit past its limit (Ray 2026-12-17: "We should decide we giving credit or
 * not"). The hub decides per tenant and says so in its /credits/balance answer; anything but `run_on_credit: true` is no.
 */
export function hubAllowsCredit(answer: { run_on_credit?: unknown } | undefined): boolean {
  return answer?.run_on_credit === true;
}

/**
 * Whether the organization is the hub's own (Sticks Platforms). The hub has no limit (Ray 2026-12-17: "But hub has no
 * limit", "Especially the administrator we can't limit him"), so its Sticks never wrap up, never stop at zero and
 * have no assigned share; its Pulsar still meters them. One-tenant engine: STICKS_TENANT is "hub". Shared engine: the
 * organization of the tenant marked as the platform's own in sticks_tenants (tenants.ts), whatever it is named.
 */
export async function isHubOrg(query: SqlQuery, org: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (env.STICKS_TENANT?.trim() === HUB_TENANT) return true;
  if (!org) return false;
  await ensureTenantsTable(query).catch(() => undefined);
  const rows = (await query(`SELECT 1 FROM sticks_tenants WHERE platform AND org_id = $1`, [org]).catch(() => [])) as unknown[];
  return rows.length > 0;
}

/** The organization a Stick belongs to. */
export async function orgOfBot(query: SqlQuery, botId: string): Promise<string | undefined> {
  if (!botId) return undefined;
  const rows = (await query(`SELECT s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [botId])) as Array<{ org: string }>;
  return rows[0]?.org;
}

/**
 * The tenant's big run: the 90th percentile of what its settled runs used in the last 30 days, in micro-dollars.
 * Undefined with fewer than MIN_RUNS_FOR_SIZE runs, so a new tenant goes by the percent alone. A small call outside any
 * chat run has credits of its own under an id with a colon (credits-run-hook.ts); it is no run, so it isn't counted.
 */
export async function bigRunMicros(query: SqlQuery, org: string, now: Date = new Date()): Promise<number | undefined> {
  const since = new Date(now.getTime() - RUN_SIZE_DAYS * 86_400_000);
  const rows = (await query(
    `SELECT percentile_cont(0.9) WITHIN GROUP (ORDER BY r.used_micros) AS p90, count(*) AS n
     FROM sticks_credit_runs r JOIN bots b ON b.id = r.stick_id JOIN spaces s ON s.id = b."spaceId"
     WHERE s."organizationId" = $1 AND r.settled_at IS NOT NULL AND r.created_at >= $2 AND r.run_id NOT LIKE '%:%'`,
    [org, since],
  ).catch(() => [])) as Array<{ p90: number | string | null; n: number | string }>;
  const n = Number(rows[0]?.n ?? 0);
  const p90 = Number(rows[0]?.p90 ?? 0);
  return n >= MIN_RUNS_FOR_SIZE && p90 > 0 ? Math.ceil(p90) : undefined;
}

/** True while this Stick waits for the renewal after wrapping up (its routines wait too). */
export async function wrappedUp(query: SqlQuery, botId: string): Promise<boolean> {
  const rows = (await query(`SELECT 1 FROM sticks_credit_paused WHERE bot_id = $1 AND reason = 'credits_wrap_up'`, [botId]).catch(() => [])) as unknown[];
  return rows.length > 0;
}
