// An assigned Stick's credit limit (Ray 2026-12-06): the owner may cap the share of the plan's credits a Stick
// assigned to a person uses (sticks_assignments.credit_cap, 0 to 1). The engine checks it when a run starts:
//   pool  = what every Stick in the workspace used since the last cycle renewal + Pulsar's current balance
//   share = what this Stick used since then / pool
// At or over its cap the run is refused with "stick_credit_cap" (a friendly message; the pause clears at renewal).
// Runs are tied to their Stick here because sticks_credit_runs keeps only the run id.
import type { CreditsTransport } from "./pulsar-credits.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ASSIGNMENTS_TABLE_SQL } from "./assigned-people.js";

export const CREDIT_RUN_BOTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_credit_run_bots (
  run_id text PRIMARY KEY,
  bot_id text NOT NULL,
  space_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

/** Notes which Stick a metered run belongs to. */
export async function recordRunBot(query: SqlQuery, runId: string, botId: string): Promise<void> {
  if (!botId) return;
  await query(CREDIT_RUN_BOTS_TABLE_SQL, []);
  await query(
    `INSERT INTO sticks_credit_run_bots (run_id, bot_id, space_id) SELECT $1, id, "spaceId" FROM bots WHERE id = $2 ON CONFLICT (run_id) DO NOTHING`,
    [runId, botId],
  );
}

/** Over the cap? Pure; tested. A pool of nothing (no balance, nothing used) is never over. */
export function overCap(cap: number, usedByStick: number, usedByAll: number, balance: number): boolean {
  const pool = usedByAll + Math.max(0, balance);
  return pool > 0 && usedByStick >= cap * pool;
}

const startOfMonth = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

/** The last cycle renewal (the tenant's own row or the bundled engine's), else the start of the month. */
export async function cycleStart(query: SqlQuery, spaceId: string, now: Date = new Date()): Promise<Date> {
  const rows = (await query(
    `SELECT GREATEST(
       (SELECT cycle_at FROM sticks_credit_renewals WHERE id = 1),
       (SELECT r.cycle_at FROM sticks_credit_renewals_org r JOIN spaces s ON s."organizationId" = r.org WHERE s.id = $1)
     ) AS at`,
    [spaceId],
  ).catch(() => [])) as Array<{ at: Date | string | null }>;
  return rows[0]?.at ? new Date(rows[0].at) : startOfMonth(now);
}

/** True when this assigned Stick may not start another run. Pulsar being unreachable never blocks a run here. */
export async function creditCapReached(query: SqlQuery, t: CreditsTransport, botId: string, now: Date = new Date()): Promise<boolean> {
  if (!botId) return false;
  await query(ASSIGNMENTS_TABLE_SQL, []);
  const a = (await query(`SELECT space_id, credit_cap FROM sticks_assignments WHERE bot_id = $1`, [botId])) as Array<{ space_id: string; credit_cap: number | null }>;
  const cap = a[0]?.credit_cap;
  if (!a[0] || cap === null || cap === undefined) return false;
  await query(CREDIT_RUN_BOTS_TABLE_SQL, []);
  const since = await cycleStart(query, a[0].space_id, now);
  const used = (await query(
    `SELECT COALESCE(SUM(r.used_micros) FILTER (WHERE b.bot_id = $1), 0) AS mine, COALESCE(SUM(r.used_micros), 0) AS all
     FROM sticks_credit_run_bots b JOIN sticks_credit_runs r ON r.run_id = b.run_id
     WHERE b.space_id = $2 AND b.created_at >= $3`,
    [botId, a[0].space_id, since],
  )) as Array<{ mine: number | string; all: number | string }>;
  let balance = 0;
  try {
    const r = await t.call("/credits/balance", {});
    if (!r.ok || typeof r.balance_micros !== "number") return false;
    balance = r.balance_micros;
  } catch {
    return false;
  }
  return overCap(Number(cap), Number(used[0]?.mine ?? 0), Number(used[0]?.all ?? 0), balance);
}
