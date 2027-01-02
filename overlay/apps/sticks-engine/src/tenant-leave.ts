// A business that leaves the one Pulsar site (agent queue items 466 and 467). Its Pulsar tells the engine with
// POST /internal/tenants/leave {site, keep_days?} and the engine secret:
//
// - no keep_days: the business is switched off. Its spaces are paused, so no Stick starts anything (a chat, a routine, a
//   regular job) and what was running is stopped; its people are signed out. Nothing is erased.
// - keep_days: its rows are gone from Pulsar. After that many days (0: now) everything the engine holds for it goes: its
//   Sticks with their computers and files, chats, memories, apps connected for the whole business, its people, and the
//   engine's own rows about it. How many days is the hub's setting; whether chats stay at all is Ray's choice (467).
//
// The organization is deleted by upstream's own deletion (patch 0144), which ends app access at the providers and may
// be cut off and tried again; its owner there has to be one person who owns another organization too, so a caretaker
// account stands in for the business's people. A look every hour erases what is due and goes on with what was cut off.
// Never the platform's own business, and never the engine's first tenant, whose people have plain ids.
//
// The privacy policy on usesticks.com promises that a closed business's chats are gone "within 30 days", so the erase
// starts EARLY_MS before the last of its days is over (agent queue item 1098 (c)).
//
// Which rows are its own is read from the columns of every table (SCOPES). A sticks_ table that names a business in another
// way stands in OTHER_ROWS, one that holds nothing of a business in NOBODYS; tenant-leave.test.ts fails on a new table that
// is in none of the three.
import { askedSql } from "./job-feedback-tables.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { SCOPES } from "./tenant-rename.js";
import { forgetTenant, newOrg, RESERVED_TENANTS_TABLE_SQL, type Tenant, tenantBySite } from "./tenants.js";

export const LEAVING_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_tenants_leaving (
  site text PRIMARY KEY,
  tenant text NOT NULL,
  org_id text NOT NULL,
  space_ids text[] NOT NULL DEFAULT '{}',
  left_at timestamptz NOT NULL,
  erase_at timestamptz,
  erased_at timestamptz
)`;

/** Kept when a business is erased: who left (nobody's data), and the names a rename left behind. */
export const TENANT_TABLES = ["sticks_tenants", "sticks_tenants_leaving", "sticks_tenants_renamed", "sticks_reserved_tenants"];
/** What stays, nobody's data in either: upstream's audit log, which says that the organization was deleted (its own time
 *  limit clears it), and its billing log, which the database lets nobody delete from (empty here: billing is off). */
const RECORDS = ["audit_events", "billing_audit_events"];
const MAX_KEEP_DAYS = 3650;
const DAY_MS = 24 * 60 * 60_000;
/** Before the end of the last day: time for the hourly look, and for a second try. */
export const EARLY_MS = 3 * 60 * 60_000;

const SPACES = `SELECT id FROM spaces WHERE "organizationId" = $1`;
const BOTS = `SELECT b.id FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE s."organizationId" = $1`;
/** Rows that name a business in a way no column of SCOPES shows. $1 is its organization, or what its people's ids start with. */
export const OTHER_ROWS: Array<{ table: string; where: string; by: "org" | "people" }> = [
  { table: "sticks_correction_words", by: "org", where: `stick IN (${BOTS})` },
  { table: "sticks_harness_events", by: "org", where: `stick IN (${BOTS}) OR thread IN (SELECT id FROM threads WHERE "spaceId" IN (${SPACES}))` },
  { table: "sticks_routine_skips", by: "org", where: `stick IN (${BOTS})` },
  { table: "sticks_rhythm_paused", by: "org", where: `routine_id IN (SELECT id FROM routines WHERE "spaceId" IN (${SPACES}))` },
  { table: "sticks_reactions", by: "org", where: `event_id IN (SELECT id FROM events WHERE "spaceId" IN (${SPACES}))` },
  { table: "sticks_run_from", by: "org", where: `run_id IN (SELECT id FROM runs WHERE "spaceId" IN (${SPACES}))` },
  { table: "sticks_senior_asked", by: "org", where: `run_id IN (SELECT id FROM runs WHERE "spaceId" IN (${SPACES}))` },
  { table: "sticks_credit_low_org", by: "org", where: `org = $1` },
  { table: "sticks_credit_renewals_org", by: "org", where: `org = $1` },
  { table: "sticks_credit_run_org", by: "org", where: `org = $1` },
  { table: "sticks_job_feedback_opened", by: "org", where: `feedback_id IN (SELECT id FROM sticks_job_feedback WHERE bot_id IN (${BOTS}))` },
  { table: "sticks_session_sign_in", by: "people", where: `session_id IN (SELECT id FROM session WHERE starts_with("userId", $1))` },
  { table: "sticks_former_people", by: "people", where: `starts_with(first_id, $1)` },
  { table: "sticks_job_feedback_asks", by: "people", where: askedSql(`starts_with(u.id, $1)`) },
];
/** Tables that hold nothing of a business, and why. */
export const NOBODYS: Record<string, string> = {
  sticks_app_catalog: "the apps anybody can connect",
  sticks_callers: "the keys of the servers that call the engine",
  sticks_chat_rest_start: "one row for the whole engine",
  sticks_credit_renewals: "one row for the whole engine",
  sticks_drain: "one row for the whole engine",
  sticks_engine_starts: "when the engine started",
  sticks_features: "one row for the whole engine",
  sticks_held_sign_in: "ids of sign-ins, without a name; one that nobody uses any more goes after a day (held-sign-ins.ts)",
  sticks_jobs: "work that waits; what gave up goes after 7 days (durable-jobs.ts)",
  sticks_model_versions: "the versions of the models",
  sticks_names: "first names for Sticks, never of people",
  sticks_onboarding: "one row for the whole engine",
  sticks_record_access_start: "one row for the whole engine",
  sticks_role_training_start: "one row for the whole engine",
  sticks_routine_checks: "counts over all businesses; they go after 90 days (routine-doctor.ts)",
  sticks_settings: "one row for the whole engine",
  sticks_skill_pins: "the platform's own skills",
};

export class LeaveRefused extends Error {}
export class LeaveUnknownSite extends Error {}

export type LeaveHooks = {
  /** Stops all work in a space and keeps it stopped (upstream's space pause). */
  pause: (spaceId: string) => Promise<unknown>;
  /** Upstream's organization deletion, as `userId` (AppHandles.deleteOrganization, patch 0144). */
  deleteOrganization: (userId: string, organizationId: string) => Promise<unknown>;
};

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const rowsOf = async <T>(query: SqlQuery, text: string, values: unknown[] = []) => (await query(text, values)) as T[];

/** keep_days as sent: undefined when the business is only switched off. */
export function keepDays(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_KEEP_DAYS) throw new LeaveRefused("keep_days is invalid");
  return value;
}

/** Records that the business at `site` has left and stops it. Asked again, it only moves the day of the erase; one that
 *  was erased and started again (queue item 815) leaves anew, with no day from the time before. */
export async function tenantLeaves(query: SqlQuery, site: string, days: number | undefined, hooks: LeaveHooks, now = new Date()): Promise<{ erase_at: string | null; erased: boolean }> {
  const t = await tenantBySite(query, site);
  if (!t) {
    const [gone] = await rowsOf<{ erased_at: Date | null }>(query, `SELECT erased_at FROM sticks_tenants_leaving WHERE site = $1`, [site]);
    if (gone?.erased_at) return { erase_at: null, erased: true };
    throw new LeaveUnknownSite("unknown site");
  }
  if (t.platform || t.legacy) throw new LeaveRefused("this business never leaves");
  const eraseAt = days === undefined ? null : new Date(now.getTime() + Math.max(days * DAY_MS - EARLY_MS, 0));
  const [row] = await rowsOf<{ erase_at: Date | null }>(
    query,
    `INSERT INTO sticks_tenants_leaving (site, tenant, org_id, left_at, erase_at, space_ids)
     VALUES ($1, $2, $3, $4, $5, ARRAY(SELECT id FROM spaces WHERE "organizationId" = $3))
     ON CONFLICT (site) DO UPDATE SET tenant = $2, org_id = $3, erased_at = NULL,
       left_at = CASE WHEN sticks_tenants_leaving.erased_at IS NULL THEN sticks_tenants_leaving.left_at ELSE $4 END,
       erase_at = CASE WHEN sticks_tenants_leaving.erased_at IS NULL THEN COALESCE($5, sticks_tenants_leaving.erase_at) ELSE $5 END,
       space_ids = CASE WHEN cardinality(EXCLUDED.space_ids) > 0 OR sticks_tenants_leaving.erased_at IS NOT NULL THEN EXCLUDED.space_ids ELSE sticks_tenants_leaving.space_ids END
     RETURNING erase_at`,
    [site, t.tenant, t.orgId, now, eraseAt],
  );
  await stopTenant(query, t, hooks);
  return { erase_at: row?.erase_at ? new Date(row.erase_at).toISOString() : null, erased: false };
}

async function stopTenant(query: SqlQuery, t: Tenant, hooks: LeaveHooks): Promise<void> {
  const prefix = `${t.userPrefix}/`;
  await query(`DELETE FROM session WHERE left("userId", length($1)) = $1`, [prefix]);
  for (const { id } of await rowsOf<{ id: string }>(query, `SELECT id FROM spaces WHERE "organizationId" = $1`, [t.orgId])) await hooks.pause(id);
}

/** Erases every business whose day has come. One that fails is logged and tried again at the next look. */
export async function eraseDueTenants(query: SqlQuery, hooks: LeaveHooks, now = new Date()): Promise<{ erased: string[]; failed: Array<{ site: string; error: string }> }> {
  const due = await rowsOf<{ site: string }>(query, `SELECT site FROM sticks_tenants_leaving WHERE erased_at IS NULL AND erase_at <= $1 ORDER BY erase_at`, [now]);
  const out = { erased: [] as string[], failed: [] as Array<{ site: string; error: string }> };
  for (const { site } of due) {
    try {
      const t = await tenantBySite(query, site);
      if (t) await eraseTenant(query, t, hooks, now);
      await query(`UPDATE sticks_tenants_leaving SET erased_at = $2 WHERE site = $1`, [site, now]);
      out.erased.push(site);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      out.failed.push({ site, error });
      console.error(JSON.stringify({ msg: "a business that left could not be erased yet", site, error }));
    }
  }
  return out;
}

/** Everything the engine holds for one business. Runs again from the start after a failure. */
export async function eraseTenant(query: SqlQuery, t: Tenant, hooks: LeaveHooks, now = new Date()): Promise<void> {
  if (t.platform || t.legacy) throw new LeaveRefused("this business never leaves");
  const prefix = `${t.userPrefix}/`;
  await stopTenant(query, t, hooks); // also when it was never only switched off
  // The engine's own rows first: they are found through the organization's spaces, Sticks and chats, and have no link
  // to them that would take them along.
  await deleteOthers(query, t);
  await deleteScoped(query, t, (table) => table.startsWith("sticks_"));

  const [org] = await rowsOf<{ id: string }>(query, `SELECT id FROM organization WHERE id = $1`, [t.orgId]);
  if (org) {
    const caretaker = await makeCaretaker(query, t, now);
    await hooks.deleteOrganization(caretaker, t.orgId);
  }
  for (const { organizationId } of await rowsOf<{ organizationId: string }>(query, `SELECT "organizationId" FROM member WHERE "userId" = $1`, [caretakerOf(t)])) {
    await query(`DELETE FROM spaces WHERE "organizationId" = $1`, [organizationId]);
    await query(`DELETE FROM organization WHERE id = $1`, [organizationId]); // the caretaker's other one, always empty
  }
  await query(`DELETE FROM "user" WHERE left(id, length($1)) = $1`, [prefix]);
  await deleteScoped(query, t, () => true); // rows of its people with no link to the user row
  await deleteBySpace(query, t);

  const left = await countLeft(query, t);
  if (left.length) throw new Error(`rows are left in ${left.join(", ")}`);
  await query(RESERVED_TENANTS_TABLE_SQL, []);
  await query(`DELETE FROM sticks_reserved_tenants WHERE tenant = $1 OR site = $2`, [t.tenant, t.site]);
  await query(`DELETE FROM sticks_tenants WHERE tenant = $1`, [t.tenant]);
  forgetTenant(t);
}

const caretakerOf = (t: Tenant) => `${t.userPrefix}/sticks-leaving`;

/** The one member the organization keeps while it is deleted, and the empty organization that account has to own too. */
async function makeCaretaker(query: SqlQuery, t: Tenant, now: Date): Promise<string> {
  const id = caretakerOf(t);
  await query(
    `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, 'Leaving', $2, false, $3, $3) ON CONFLICT (id) DO NOTHING`,
    [id, `leaving-${t.orgId}@deleted.sticks.invalid`, now],
  );
  await query(`DELETE FROM member WHERE "organizationId" = $1 AND "userId" <> $2`, [t.orgId, id]);
  const owns = async (orgId: string) =>
    query(`INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (gen_random_uuid()::text, $1, $2, 'owner', $3) ON CONFLICT DO NOTHING`, [orgId, id, now]);
  await owns(t.orgId);
  const other = await rowsOf(query, `SELECT 1 FROM member WHERE "userId" = $1 AND "organizationId" <> $2`, [id, t.orgId]);
  if (!other.length) await owns((await newOrg(query, "Leaving", now)).orgId);
  return id;
}

type Column = { table_name: string; column_name: string };

/** Every column that ties a row to an organization, space, Stick, chat or person (SCOPES), or to a tenant's name or site. */
async function columns(query: SqlQuery): Promise<Column[]> {
  const found = await rowsOf<Column>(
    query,
    `SELECT c.table_name, c.column_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE'
        AND (c.column_name = ANY($1) OR (c.column_name IN ('tenant', 'site') AND c.table_name LIKE 'sticks\\_%'))
      ORDER BY c.table_name, c.column_name`,
    [Object.keys(SCOPES)],
  );
  return found.filter((c) => !TENANT_TABLES.includes(c.table_name) && !RECORDS.includes(c.table_name));
}

function scoped(column: string, t: Tenant): { where: string; value: string } {
  if (column === "tenant") return { where: `tenant = $1`, value: t.tenant };
  if (column === "site") return { where: `site = $1`, value: t.site };
  const scope = SCOPES[column]!;
  return scope === "LIKE"
    ? { where: `left(${q(column)}::text, length($1)) = $1`, value: `${t.userPrefix}/` }
    : { where: `${q(column)}::text ${scope}`, value: t.orgId };
}

const valueOf = (by: "org" | "people", t: Tenant) => (by === "org" ? t.orgId : `${t.userPrefix}/`);

async function othersHere(query: SqlQuery): Promise<typeof OTHER_ROWS> {
  const here = await rowsOf<{ table_name: string }>(query, `SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ANY($1)`, [
    [...OTHER_ROWS.map((o) => o.table), "sticks_job_feedback"],
  ]);
  const names = new Set(here.map((r) => r.table_name));
  return OTHER_ROWS.filter((o) => names.has(o.table) && (!o.where.includes("FROM sticks_job_feedback ") || names.has("sticks_job_feedback")));
}

async function deleteOthers(query: SqlQuery, t: Tenant): Promise<void> {
  for (const { table, where, by } of await othersHere(query)) await query(`DELETE FROM ${q(table)} WHERE ${where}`, [valueOf(by, t)]);
}

async function deleteScoped(query: SqlQuery, t: Tenant, which: (table: string) => boolean): Promise<void> {
  for (const { table_name: table, column_name: column } of await columns(query)) {
    if (!which(table)) continue;
    const { where, value } = scoped(column, t);
    await query(`DELETE FROM ${q(table)} WHERE ${where}`, [value]);
  }
}

/** Rows that named one of its spaces with no link to it (usage, app access, payments): only the kept ids still find them. */
async function deleteBySpace(query: SqlQuery, t: Tenant): Promise<void> {
  const [kept] = await rowsOf<{ space_ids: string[] }>(query, `SELECT space_ids FROM sticks_tenants_leaving WHERE site = $1`, [t.site]);
  if (!kept?.space_ids.length) return;
  for (const { table_name: table, column_name: column } of await columns(query)) {
    if (column === "spaceId" || column === "space_id") await query(`DELETE FROM ${q(table)} WHERE ${q(column)}::text = ANY($1)`, [kept.space_ids]);
  }
}

async function countLeft(query: SqlQuery, t: Tenant): Promise<string[]> {
  const out: string[] = [];
  for (const { table_name: table, column_name: column } of await columns(query)) {
    const { where, value } = scoped(column, t);
    if ((await rowsOf(query, `SELECT 1 FROM ${q(table)} WHERE ${where} LIMIT 1`, [value])).length) out.push(`${table}.${column}`);
  }
  for (const { table, where, by } of await othersHere(query)) {
    if ((await rowsOf(query, `SELECT 1 FROM ${q(table)} WHERE ${where} LIMIT 1`, [valueOf(by, t)])).length) out.push(table);
  }
  return out;
}
