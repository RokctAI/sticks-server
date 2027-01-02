// Rename a tenant in place (queue item 115, the one-site switch-over plan). The hub's Sticks, chats and memories live in
// engine tenant "hub" at platform.usesticks.com; on the one Pulsar site the hub is the business "sticks-platforms" at
// sp.usesticks.com. Registering that name would make a new, empty organization (tenants.ts refuses a known tenant at a
// new address), so the tenant row is renamed instead: the organization, its spaces, Sticks, chats, memories and people
// stay exactly where they are. Its users keep their ids because ids start with the tenant's user prefix, which a rename
// never changes, and the platform flag travels with the row (tenants.ts TENANTS_COLUMNS_SQL).
//
// What changes: the sticks_tenants row (name and address), and the few engine rows keyed by the name or the address
// (its Pulsar listener, its plan per address, its caller key binding, a drain mark, its onboarding sessions). The old
// name and address are remembered in sticks_tenants_renamed, so a Pulsar that still starts under them gets a refusal,
// not a new empty organization. Renaming back (the same command with the names swapped) is the way back.
//
// Caller: `sticks-org rename-tenant` (sticks-org.ts), inside the engine container, in one transaction, with a backup of
// every row it changes written first and the tenant's rows counted before and after. Running it live is Ray's yes (step
// 5 of the switch-over plan), with the engine drained; POST /internal/resume then reloads the tenant list.
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTenantsTable, NAME, PLATFORM_TENANT_NAMES, RESERVED_TENANTS_TABLE_SQL, TenantError } from "./tenants.js";

export class TenantRenameError extends TenantError {}

export type RenameInput = { from: unknown; to: unknown; site: unknown };

/** Engine tables keyed by the tenant's name or address, besides sticks_tenants. A table not made yet is skipped. */
export const KEYED_ROWS: Array<{ table: string; column: string; by: "tenant" | "site" }> = [
  { table: "sticks_tenant_pulsar", column: "tenant", by: "tenant" },
  { table: "sticks_onboarding_sessions", column: "tenant", by: "tenant" },
  { table: "sticks_site_features", column: "site", by: "site" },
  { table: "sticks_caller_sites", column: "site", by: "site" },
  { table: "sticks_drain_sites", column: "site", by: "site" },
];

export type RenamePlan = {
  from: { tenant: string; site: string };
  to: { tenant: string; site: string };
  orgId: string;
  spaceId: string;
  userPrefix: string;
  platform: boolean;
  /** Rows of the tenant's organization, per table (and column), before the change (every table, zeros included). */
  counts: Record<string, number>;
  /** Every row the rename changes, as it is now: the backup. */
  backup: Record<string, Array<Record<string, unknown>>>;
  /** How many rows each table will change. */
  changes: Record<string, number>;
};

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function tableExists(query: SqlQuery, table: string): Promise<boolean> {
  const rows = (await query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [table])) as Array<{ ok: boolean }>;
  return rows[0]?.ok === true;
}

async function columnExists(query: SqlQuery, table: string, column: string): Promise<boolean> {
  const rows = (await query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
    [table, column],
  )) as unknown[];
  return rows.length > 0;
}

const SPACES = `SELECT id FROM spaces WHERE "organizationId" = $1`;
const BOTS = `SELECT b.id FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE s."organizationId" = $1`;
const THREADS = `SELECT t.id FROM threads t JOIN spaces s ON s.id = t."spaceId" WHERE s."organizationId" = $1`;
/** How a column ties a row to one organization ($1) or to the tenant's users ($2 = user prefix). */
export const SCOPES: Record<string, string> = {
  organizationId: `= $1`,
  org_id: `= $1`,
  spaceId: `IN (${SPACES})`,
  space_id: `IN (${SPACES})`,
  botId: `IN (${BOTS})`,
  bot_id: `IN (${BOTS})`,
  stick_id: `IN (${BOTS})`,
  threadId: `IN (${THREADS})`,
  thread_id: `IN (${THREADS})`,
  userId: `LIKE`,
  user_id: `LIKE`,
};

/**
 * The tenant's rows in every table, found by the columns that tie a row to its organization, spaces, Sticks, chats or
 * users. The schema is read at run time, so an upstream upgrade needs no change here. A rename changes none of these.
 */
export async function countTenantRows(query: SqlQuery, orgId: string, userPrefix: string): Promise<Record<string, number>> {
  const cols = (await query(
    `SELECT c.table_name, c.column_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE' AND c.column_name = ANY($1)
      ORDER BY c.table_name, c.column_name`,
    [Object.keys(SCOPES)],
  )) as Array<{ table_name: string; column_name: string }>;
  const out: Record<string, number> = {};
  const prefix = `${userPrefix}/`;
  for (const { table_name: table, column_name: column } of cols) {
    const scope = SCOPES[column]!;
    const where = scope === "LIKE" ? `left(${q(column)}::text, length($1)) = $1` : `${q(column)}::text ${scope}`;
    const rows = (await query(`SELECT count(*)::int AS n FROM ${q(table)} WHERE ${where}`, [scope === "LIKE" ? prefix : orgId])) as Array<{ n: number }>;
    out[`${table}.${column}`] = rows[0]?.n ?? 0;
  }
  const users = (await query(`SELECT count(*)::int AS n FROM "user" WHERE left(id, length($1)) = $1`, [prefix])) as Array<{ n: number }>;
  out["user.id"] = users[0]?.n ?? 0;
  const org = (await query(`SELECT count(*)::int AS n FROM organization WHERE id = $1`, [orgId])) as Array<{ n: number }>;
  out["organization.id"] = org[0]?.n ?? 0;
  return out;
}

/** True when the whole engine, or this tenant's address, is drained (drain.ts), so no Stick is mid-step. */
async function drained(query: SqlQuery, site: string): Promise<boolean> {
  if (await tableExists(query, "sticks_drain")) {
    const all = (await query(`SELECT draining FROM sticks_drain WHERE id = 1`, [])) as Array<{ draining: boolean }>;
    if (all[0]?.draining === true) return true;
  }
  if (await tableExists(query, "sticks_drain_sites")) {
    const one = (await query(`SELECT 1 FROM sticks_drain_sites WHERE site = $1`, [site])) as unknown[];
    if (one.length) return true;
  }
  return false;
}

/**
 * Checks a rename and gathers what it would change, changing nothing. Refused: an unknown tenant, a bad name or
 * address, a new name or address another tenant (live, reserved or renamed away) holds, a new name another tenant's
 * users start with, and (unless `check`) an engine that is not drained.
 */
export async function planTenantRename(query: SqlQuery, input: RenameInput, opts: { check?: boolean } = {}): Promise<RenamePlan> {
  const { from, to, site } = input;
  if (typeof from !== "string" || !NAME.test(from)) throw new TenantRenameError("the tenant to rename is invalid");
  if (typeof to !== "string" || !NAME.test(to)) throw new TenantRenameError("the new tenant name is invalid");
  if (typeof site !== "string" || !NAME.test(site)) throw new TenantRenameError("the new site is invalid");
  await ensureTenantsTable(query);
  await query(RESERVED_TENANTS_TABLE_SQL, []);
  const rows = (await query(`SELECT * FROM sticks_tenants WHERE tenant = $1`, [from])) as Array<Record<string, unknown>>;
  const row = rows[0];
  if (!row) throw new TenantRenameError(`no tenant named ${from} in this engine`);
  const oldSite = String(row.site);
  if (PLATFORM_TENANT_NAMES.includes(to) && row.platform !== true) throw new TenantRenameError(`only the platform's own tenant may be named ${to}`);
  if (to === from && site === oldSite) throw new TenantRenameError("the tenant already has that name and site");
  const taken = (await query(`SELECT tenant FROM sticks_tenants WHERE (tenant = $1 OR site = $2) AND tenant <> $3`, [to, site, from])) as unknown[];
  if (taken.length) throw new TenantRenameError("the new name or site already belongs to another tenant");
  const reserved = (await query(`SELECT tenant FROM sticks_reserved_tenants WHERE tenant = $1 OR site = $2`, [to, site])) as unknown[];
  if (reserved.length) throw new TenantRenameError("the new name or site is reserved for a signup");
  const prefixed = (await query(`SELECT tenant FROM sticks_tenants WHERE user_prefix = $1 AND tenant <> $2`, [to, from])) as unknown[];
  if (prefixed.length) throw new TenantRenameError("the new name is in use by another tenant's users");
  const renamedAway = (await query(`SELECT tenant, renamed_to FROM sticks_tenants_renamed WHERE (tenant = $1 OR site = $2) AND renamed_to <> $3`, [
    to,
    site,
    from,
  ])) as unknown[];
  if (renamedAway.length) throw new TenantRenameError("the new name or site was another tenant's before it was renamed");
  if (!opts.check && !(await drained(query, oldSite))) {
    throw new TenantRenameError("drain the engine first (POST /internal/drain), so no Stick is mid-step during the rename");
  }

  const backup: RenamePlan["backup"] = { sticks_tenants: [row] };
  const changes: RenamePlan["changes"] = { sticks_tenants: 1 };
  for (const k of KEYED_ROWS) {
    if (!(await tableExists(query, k.table)) || !(await columnExists(query, k.table, k.column))) continue;
    const oldKey = k.by === "tenant" ? from : oldSite;
    const newKey = k.by === "tenant" ? to : site;
    const found = (await query(`SELECT * FROM ${q(k.table)} WHERE ${q(k.column)} = $1`, [oldKey])) as Array<Record<string, unknown>>;
    if (oldKey !== newKey) {
      const clash = (await query(`SELECT 1 FROM ${q(k.table)} WHERE ${q(k.column)} = $1 LIMIT 1`, [newKey])) as unknown[];
      if (clash.length) throw new TenantRenameError(`${k.table} already has a row for ${newKey}`);
    }
    backup[k.table] = found;
    changes[k.table] = oldKey === newKey ? 0 : found.length;
  }
  const userPrefix = String(row.user_prefix ?? from);
  return {
    from: { tenant: from, site: oldSite },
    to: { tenant: to, site },
    orgId: String(row.org_id),
    spaceId: String(row.space_id),
    userPrefix,
    platform: row.platform === true,
    counts: await countTenantRows(query, String(row.org_id), userPrefix),
    backup,
    changes,
  };
}

/**
 * Makes the change a plan describes. Run it in the same transaction as planTenantRename, after the backup is written.
 * Returns the rows each table changed.
 */
export async function applyTenantRename(query: SqlQuery, plan: RenamePlan, now: Date = new Date()): Promise<Record<string, number>> {
  const { from, to } = plan;
  const changed: Record<string, number> = {};
  // A rename clears the old record of the name it takes (renaming back), then records the name it leaves.
  await query(`DELETE FROM sticks_tenants_renamed WHERE tenant = $1 OR site = $2 OR tenant = $3 OR site = $4`, [
    to.tenant,
    to.site,
    from.tenant,
    from.site,
  ]);
  const t = (await query(`UPDATE sticks_tenants SET tenant = $2, site = $3 WHERE tenant = $1 RETURNING 1`, [from.tenant, to.tenant, to.site])) as unknown[];
  if (t.length !== 1) throw new TenantRenameError("the tenant row changed while renaming it");
  changed.sticks_tenants = t.length;
  for (const k of KEYED_ROWS) {
    if (!(k.table in plan.backup)) continue;
    const [oldKey, newKey] = k.by === "tenant" ? [from.tenant, to.tenant] : [from.site, to.site];
    if (oldKey === newKey) {
      changed[k.table] = 0;
      continue;
    }
    const r = (await query(`UPDATE ${q(k.table)} SET ${q(k.column)} = $2 WHERE ${q(k.column)} = $1 RETURNING 1`, [oldKey, newKey])) as unknown[];
    changed[k.table] = r.length;
  }
  if (from.tenant !== to.tenant || from.site !== to.site) {
    await query(`INSERT INTO sticks_tenants_renamed (tenant, site, renamed_to, renamed_at) VALUES ($1, $2, $3, $4)`, [
      from.tenant,
      from.site,
      to.tenant,
      now,
    ]);
  }
  return changed;
}

/**
 * Checks the renamed row and the tenant's rows after the change: the same organization, space, key, user prefix and
 * platform flag, and the same number of rows in every table. Throws (so the caller rolls back) on any difference.
 */
export async function verifyTenantRename(query: SqlQuery, plan: RenamePlan): Promise<Record<string, number>> {
  const rows = (await query(`SELECT * FROM sticks_tenants WHERE tenant = $1`, [plan.to.tenant])) as Array<Record<string, unknown>>;
  const row = rows[0];
  const before = plan.backup.sticks_tenants![0]!;
  if (!row || row.site !== plan.to.site) throw new TenantRenameError("the renamed tenant is not there");
  for (const col of ["org_id", "space_id", "public_key", "legacy", "user_prefix", "platform"]) {
    if (String(row[col]) !== String(before[col])) throw new TenantRenameError(`the renamed tenant's ${col} changed`);
  }
  const after = await countTenantRows(query, plan.orgId, plan.userPrefix);
  const keys = new Set([...Object.keys(plan.counts), ...Object.keys(after)]);
  const differ = [...keys].filter((k) => plan.counts[k] !== after[k]);
  if (differ.length) throw new TenantRenameError(`row counts changed: ${differ.join(", ")}`);
  return after;
}

export type RenameReport = {
  renamed: boolean;
  from: { tenant: string; site: string };
  to: { tenant: string; site: string };
  organization: string;
  platform: boolean;
  changes: Record<string, number>;
  rows_before: Record<string, number>;
  rows_after?: Record<string, number>;
};

/** Only the tables that hold some of the tenant's rows, so the report stays short. */
const nonZero = (counts: Record<string, number>) => Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));

/**
 * The whole rename on one database connection (sticks-org rename-tenant): plan, write the backup, change, check, then
 * COMMIT; any failure rolls back and nothing changes. With `check` it only plans and reports (no backup, no drain
 * needed, nothing changed).
 */
export async function renameTenant(
  query: SqlQuery,
  input: RenameInput,
  opts: { check?: boolean; writeBackup?: (json: string) => void; now?: Date } = {},
): Promise<RenameReport> {
  if (opts.check) {
    const plan = await planTenantRename(query, input, { check: true });
    return { renamed: false, from: plan.from, to: plan.to, organization: plan.orgId, platform: plan.platform, changes: plan.changes, rows_before: nonZero(plan.counts) };
  }
  if (!opts.writeBackup) throw new TenantRenameError("a rename needs a backup file");
  await query("BEGIN");
  try {
    const plan = await planTenantRename(query, input);
    opts.writeBackup(JSON.stringify({ version: 1, kind: "tenant-rename", at: (opts.now ?? new Date()).toISOString(), plan }, null, 2));
    const changes = await applyTenantRename(query, plan, opts.now);
    const after = await verifyTenantRename(query, plan);
    await query("COMMIT");
    return { renamed: true, from: plan.from, to: plan.to, organization: plan.orgId, platform: plan.platform, changes, rows_before: nonZero(plan.counts), rows_after: nonZero(after) };
  } catch (error) {
    await query("ROLLBACK");
    throw error;
  }
}
