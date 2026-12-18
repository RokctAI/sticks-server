// What the signed-in person used this credit cycle, for the profile card under their name (Ray 2026-12-17: "Make
// the change"). Upstream's usage/summary counts all time, so the card never started again. This counts from the
// last cycle renewal Pulsar reported (the tenant's own row or the bundled engine's), else from the 1st of the month
// (UTC): a hub administrator with no limit has no renewal, and still sees the card start again each month.
// Same rows as usage/summary: the person's own customer-funded usage records, in every space they belong to.
import type { SqlQuery } from "./plugin-draft-store.js";
import { CREDIT_RENEWALS_ORG_TABLE_SQL, CREDIT_RENEWALS_TABLE_SQL } from "./pulsar-credits.js";

export const startOfMonthUtc = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

/** The later of the recorded cycle renewals, unless it is in the future; none: the start of the month. Pure; tested. */
export function cycleSince(renewals: Array<Date | string | null | undefined>, now: Date = new Date()): Date {
  const at = renewals.map((r) => (r ? new Date(r).getTime() : NaN)).filter((t) => Number.isFinite(t) && t <= now.getTime());
  return at.length ? new Date(Math.max(...at)) : startOfMonthUtc(now);
}

/** When this cycle started for an organization (org undefined: the bundled engine's row only). */
export async function orgCycleStart(query: SqlQuery, org: string | undefined, now: Date = new Date()): Promise<Date> {
  await query(CREDIT_RENEWALS_TABLE_SQL, []);
  const rows = [...((await query(`SELECT cycle_at FROM sticks_credit_renewals WHERE id = 1`, []).catch(() => [])) as Array<{ cycle_at: Date | string | null }>)];
  if (org !== undefined) {
    await query(CREDIT_RENEWALS_ORG_TABLE_SQL, []);
    rows.push(...((await query(`SELECT cycle_at FROM sticks_credit_renewals_org WHERE org = $1`, [org]).catch(() => [])) as Array<{ cycle_at: Date | string | null }>));
  }
  return cycleSince(rows.map((r) => r.cycle_at), now);
}

type Totals = { runs: number | string | null; tokens: number | string | null; cost: number | string | null; calls: number | string | null };

/** The answer in usage/summary's shape (runs, modelCalls, totalTokens, costUsd) plus `since`. Pure; tested. */
export function cycleView(row: Totals | undefined, since: Date) {
  const n = (v: number | string | null | undefined) => (v === null || v === undefined ? 0 : Number(v));
  return { since: since.toISOString(), runs: n(row?.runs), modelCalls: n(row?.calls), totalTokens: n(row?.tokens), costUsd: n(row?.cost) };
}

/** What [userId] used since this cycle began. */
export async function cycleUsage(query: SqlQuery, userId: string, org: string | undefined, now: Date = new Date()) {
  const since = await orgCycleStart(query, org, now);
  const rows = (await query(
    `SELECT COUNT(DISTINCT COALESCE(u."parentRunId", u."runId")) AS runs, COUNT(*) AS calls,
            SUM(u."totalTokens") AS tokens, SUM(u."costUsd") AS cost
       FROM usage_records u
      WHERE u."userId" = $1 AND u."fundingSource" = 'customer' AND u."createdAt" >= $2::timestamp(3)`,
    // usage_records keeps UTC wall time without a zone, as upstream reads it (usage-breakdown.ts).
    [userId, since.toISOString()],
  )) as Totals[];
  return cycleView(rows[0], since);
}
