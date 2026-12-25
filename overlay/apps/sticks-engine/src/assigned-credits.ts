// An assigned Stick's credit limit (Ray 2026-12-06): the owner may cap the share of the plan's credits a Stick
// assigned to a person uses (sticks_assignments.credit_cap, 0 to 1). The engine checks it when a run starts:
//   pool  = what every Stick in the workspace used since the last cycle renewal + Pulsar's current balance
//   share = what this Stick used since then / pool
// At or over its cap the run is refused with "stick_credit_cap" (a friendly message; the pause clears at renewal).
// Runs are tied to their Stick here because sticks_credit_runs keeps only the run id.
import type { CreditsTransport } from "./pulsar-credits.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ASSIGNMENTS_TABLE_SQL } from "./assigned-people.js";
import { startOfMonthUtc } from "./cycle-usage.js";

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

/** The last cycle renewal (the tenant's own row or the bundled engine's), else the start of the month. */
export async function cycleStart(query: SqlQuery, spaceId: string, now: Date = new Date()): Promise<Date> {
  const rows = (await query(
    `SELECT GREATEST(
       (SELECT cycle_at FROM sticks_credit_renewals WHERE id = 1),
       (SELECT r.cycle_at FROM sticks_credit_renewals_org r JOIN spaces s ON s."organizationId" = r.org WHERE s.id = $1)
     ) AS at`,
    [spaceId],
  ).catch(() => [])) as Array<{ at: Date | string | null }>;
  return rows[0]?.at ? new Date(rows[0].at) : startOfMonthUtc(now);
}

/** An assigned Stick's cap and what it and the whole space used this cycle, in micro-dollars; undefined without a cap. */
async function capOf(query: SqlQuery, botId: string, now: Date): Promise<{ cap: number; mine: number; all: number } | undefined> {
  if (!botId) return undefined;
  await query(ASSIGNMENTS_TABLE_SQL, []);
  const a = (await query(`SELECT space_id, credit_cap FROM sticks_assignments WHERE bot_id = $1`, [botId])) as Array<{ space_id: string; credit_cap: number | null }>;
  const cap = a[0]?.credit_cap;
  if (!a[0] || cap === null || cap === undefined) return undefined;
  await query(CREDIT_RUN_BOTS_TABLE_SQL, []);
  const since = await cycleStart(query, a[0].space_id, now);
  const used = (await query(
    `SELECT COALESCE(SUM(r.used_micros) FILTER (WHERE b.bot_id = $1), 0) AS mine, COALESCE(SUM(r.used_micros), 0) AS all
     FROM sticks_credit_run_bots b JOIN sticks_credit_runs r ON r.run_id = b.run_id
     WHERE b.space_id = $2 AND b.created_at >= $3`,
    [botId, a[0].space_id, since],
  )) as Array<{ mine: number | string; all: number | string }>;
  return { cap: Number(cap), mine: Number(used[0]?.mine ?? 0), all: Number(used[0]?.all ?? 0) };
}

/** Where an assigned Stick stands in its share, for its own look-up (credits-look.ts); undefined without a cap. */
export async function capUse(query: SqlQuery, botId: string, balance: number, now: Date = new Date()): Promise<{ cap: number; used: number; left: number } | undefined> {
  const c = await capOf(query, botId, now);
  return c && { cap: c.cap, used: c.mine, left: Math.max(0, c.cap * (c.all + Math.max(0, balance)) - c.mine) };
}

/** True when this assigned Stick may not start another run. Pulsar being unreachable never blocks a run here. */
export async function creditCapReached(query: SqlQuery, t: CreditsTransport, botId: string, now: Date = new Date()): Promise<boolean> {
  const c = await capOf(query, botId, now);
  if (!c) return false;
  let balance = 0;
  try {
    const r = await t.call("/credits/balance", {});
    if (!r.ok || typeof r.balance_micros !== "number") return false;
    balance = r.balance_micros;
  } catch {
    return false;
  }
  return overCap(c.cap, c.mine, c.all, balance);
}

/** Pulsar's work counts (core pulsar/work_share.py, POST /work/share on the engine socket). */
export type WorkShareTransport = { call(path: "/work/share", body: Record<string, unknown>): Promise<{ ok: boolean; counts?: Record<string, number> }> };

export type AssignedOverview = {
  bot_id: string; person: string; person_name: string; kind: "junior" | "pa"; credit_cap: number | null;
  person_work: number | null; stick_work: number | null; stick_share: number | null; credits_share: number; flag: boolean;
};

/** The Stick did nearly all the work: 90% or more of at least 10 changes. Pure; tested. */
export function nearlyAll(personWork: number, stickWork: number): boolean {
  const total = personWork + stickWork;
  return total >= 10 && stickWork / total >= 0.9;
}

/**
 * The owner's "Assigned Sticks" view: for each assigned Stick, the person's own changes in Pulsar against the Stick's
 * (its Pulsar account), its share of the credits used this cycle, and the nearly-all flag. Work counts are null when
 * Pulsar does not answer or the Stick has no Pulsar account yet.
 */
export async function assignedOverview(query: SqlQuery, spaceId: string, t: WorkShareTransport | undefined, now: Date = new Date()): Promise<AssignedOverview[]> {
  await query(ASSIGNMENTS_TABLE_SQL, []);
  await query(CREDIT_RUN_BOTS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT a.bot_id, a.person, a.person_name, a.kind, a.credit_cap, p.pulsar_user
     FROM sticks_assignments a JOIN bots b ON b.id = a.bot_id AND b."archivedAt" IS NULL
     LEFT JOIN sticks_pulsar_tokens p ON p.stick_id = a.bot_id
     WHERE a.space_id = $1 ORDER BY a.person_name`,
    [spaceId],
  ).catch(() => [])) as Array<{ bot_id: string; person: string; person_name: string; kind: "junior" | "pa"; credit_cap: number | null; pulsar_user: string | null }>;
  if (!rows.length) return [];
  const since = await cycleStart(query, spaceId, now);
  const used = (await query(
    `SELECT b.bot_id, COALESCE(SUM(r.used_micros), 0) AS used FROM sticks_credit_run_bots b JOIN sticks_credit_runs r ON r.run_id = b.run_id
     WHERE b.space_id = $1 AND b.created_at >= $2 GROUP BY b.bot_id`,
    [spaceId, since],
  )) as Array<{ bot_id: string; used: number | string }>;
  const total = used.reduce((n, u) => n + Number(u.used), 0);
  const usedBy = new Map(used.map((u) => [u.bot_id, Number(u.used)]));
  let counts: Record<string, number> | undefined;
  if (t) {
    const people = [...new Set(rows.flatMap((r) => [r.person, r.pulsar_user ?? ""]).filter(Boolean))];
    try {
      const r = await t.call("/work/share", { people, since: since.toISOString() });
      if (r.ok && r.counts) counts = r.counts;
    } catch {
      counts = undefined;
    }
  }
  return rows.map((r) => {
    const person = counts ? (counts[r.person] ?? 0) : null;
    const stick = counts && r.pulsar_user ? (counts[r.pulsar_user] ?? 0) : null;
    const both = person !== null && stick !== null ? person + stick : 0;
    return {
      bot_id: r.bot_id, person: r.person, person_name: r.person_name, kind: r.kind, credit_cap: r.credit_cap,
      person_work: person, stick_work: stick, stick_share: both > 0 ? stick! / both : null,
      credits_share: total > 0 ? (usedBy.get(r.bot_id) ?? 0) / total : 0,
      flag: person !== null && stick !== null && nearlyAll(person, stick),
    };
  });
}
