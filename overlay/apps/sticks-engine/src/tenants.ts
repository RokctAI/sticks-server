// Many tenants in one engine (Ray 11-22: "A shared docker means all tenants will use that same rakazo that is
// inside their docker"). Each tenant is its own upstream organization with its own default space; upstream's
// per-space row-level security and membership keep tenants apart. A tenant is found at sign-in from the Pulsar
// site that signed the token. Callers: Pulsar's first start registers its tenant (POST /internal/tenants, engine
// secret); the front door looks the signer up on every sign-in. The tenant given by STICKS_TENANT (the one
// engine-per-tenant setup) is registered at boot, so existing dockers keep working unchanged.
import { randomUUID } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";
import { slugOf, spaceName } from "./first-boot.js";

/** The tenant name the hub registers under today (core: STICKS_TENANT on the hub, PlatformStack #523). */
export const HUB_TENANT = "hub";
/** The name Sticks Platforms has on the one Pulsar site (core pulsar.platform_workspaces.home, "sticks-platforms"). */
export const PLATFORM_BUSINESS_TENANT = "sticks-platforms";
/** The names the platform's own business registers under. Only the first one registered gets the platform flag; the
 *  other is then refused (rename the tenant instead, tenant-rename.ts), so the hub never gets a second, empty space. */
export const PLATFORM_TENANT_NAMES = [HUB_TENANT, PLATFORM_BUSINESS_TENANT];

export const TENANTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_tenants (
  tenant text PRIMARY KEY,
  site text NOT NULL UNIQUE,
  org_id text NOT NULL UNIQUE,
  space_id text NOT NULL,
  public_key text NOT NULL,
  legacy boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

// Two columns added later (queue item 115, the hub's space becoming Sticks Platforms without moving anything):
// - user_prefix: what the tenant's engine user ids start with ("<user_prefix>/<Pulsar user>"). It is the tenant name
//   at registration and never changes, so a renamed tenant keeps its users, and with them its Sticks and chats.
//   Unique: no new tenant can take a name that another tenant's user ids already start with.
// - platform: the platform's own business (Sticks Platforms): no credit limit, the lead Stick and the hub team at the
//   owner's sign-in, the onboarding token, and an Administrator who is never deleted. It was the tenant named "hub";
//   the flag is set from the name once (when the column is added, or when the tenant first registers) and then
//   travels with the row when it is renamed. At most one tenant has it.
// Each statement can run again safely; ensureTenantsTable runs them once per engine process.
export const TENANTS_COLUMNS_SQL = [
  `ALTER TABLE sticks_tenants ADD COLUMN IF NOT EXISTS user_prefix text`,
  `UPDATE sticks_tenants SET user_prefix = tenant WHERE user_prefix IS NULL`,
  `ALTER TABLE sticks_tenants ALTER COLUMN user_prefix SET NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sticks_tenants_user_prefix ON sticks_tenants (user_prefix)`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = current_schema() AND table_name = 'sticks_tenants' AND column_name = 'platform') THEN
       ALTER TABLE sticks_tenants ADD COLUMN platform boolean NOT NULL DEFAULT false;
       UPDATE sticks_tenants SET platform = true WHERE tenant = (
         SELECT tenant FROM sticks_tenants WHERE tenant IN ('${HUB_TENANT}', '${PLATFORM_BUSINESS_TENANT}')
          ORDER BY tenant = '${HUB_TENANT}' DESC LIMIT 1);
     END IF;
   END $$`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sticks_tenants_one_platform ON sticks_tenants (platform) WHERE platform`,
];

// The names and addresses a renamed tenant had (tenant-rename.ts). Registering under one is refused, so a Pulsar that
// still starts under the old name gets no new, empty organization; renaming back to it clears the row.
export const RENAMED_TENANTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_tenants_renamed (
  tenant text PRIMARY KEY,
  site text NOT NULL UNIQUE,
  renamed_to text NOT NULL,
  renamed_at timestamptz NOT NULL DEFAULT now()
)`;

// Accounts that were deleted (account-delete.ts; agent queue item 1130). An engine user id holds the name a person signs in
// with, their email, and what a deleted person made (Sticks, chats, routines) keeps that id. Somebody who signs up later
// with the same email is somebody else, so they get an id of their own: "<user_prefix>/#<times>/<name>" (engineUserId).
export const FORMER_PEOPLE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_former_people (
  first_id text PRIMARY KEY,
  times int NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

const ensuredTables = new WeakMap<SqlQuery, Promise<void>>();
/** The tenant tables with their later columns, made once per query function; a failed run is tried again next call. */
export function ensureTenantsTable(query: SqlQuery): Promise<void> {
  let done = ensuredTables.get(query);
  if (!done) {
    done = (async () => {
      await query(TENANTS_TABLE_SQL, []);
      for (const statement of TENANTS_COLUMNS_SQL) await query(statement, []);
      await query(RENAMED_TENANTS_TABLE_SQL, []);
      await query(FORMER_PEOPLE_TABLE_SQL, []);
    })().catch((error) => {
      ensuredTables.delete(query);
      throw error;
    });
    ensuredTables.set(query, done);
  }
  return done;
}

export type Tenant = {
  tenant: string;
  site: string;
  orgId: string;
  spaceId: string;
  publicKey: string;
  legacy: boolean;
  /** What its users' engine ids start with (TENANTS_COLUMNS_SQL); the tenant name unless it was renamed. */
  userPrefix: string;
  /** The platform's own business, Sticks Platforms (TENANTS_COLUMNS_SQL). */
  platform: boolean;
};

export class TenantError extends Error {}
/** Registration that would change an existing tenant's key. Rotation is a separate, signed call (later). */
export class TenantConflictError extends TenantError {}

/** Every registered tenant by signing site, kept in memory so a refused sign-in never touches the database.
 *  One engine process per docker (spec 4.2), so this process sees every registration. */
const bySite = new Map<string, Tenant>();
const remember = (t: Tenant) => {
  for (const [site, known] of bySite) if (known.tenant === t.tenant) bySite.delete(site);
  bySite.set(t.site, t);
  return t;
};

/** How many accounts of a name were deleted, by the id the first of them had. In memory like the tenants, for engineUserId. */
const former = new Map<string, number>();

/** Fills the in-memory lists from the database; called once at start. */
export async function loadTenants(query: SqlQuery): Promise<number> {
  await ensureTenantsTable(query);
  const rows = (await query(`SELECT * FROM sticks_tenants`, [])) as Array<Record<string, unknown>>;
  bySite.clear();
  for (const r of rows) remember(toTenant(r));
  const gone = (await query(`SELECT first_id, times FROM sticks_former_people`, [])) as Array<{ first_id: string; times: number }>;
  former.clear();
  for (const g of gone) former.set(g.first_id, g.times);
  return bySite.size;
}

/** Takes a tenant that was erased (tenant-leave.ts) out of memory, with the names its deleted accounts had. */
export function forgetTenant(t: Pick<Tenant, "tenant" | "userPrefix">): void {
  for (const [site, known] of bySite) if (known.tenant === t.tenant) bySite.delete(site);
  for (const id of former.keys()) if (id.startsWith(`${t.userPrefix}/`)) former.delete(id);
}

/** The tenant whose Pulsar site signed a token, from memory only. */
export function knownTenant(site: string): Tenant | undefined {
  return bySite.get(site);
}

export const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function toTenant(r: Record<string, unknown>): Tenant {
  return {
    tenant: r.tenant as string, site: r.site as string, orgId: r.org_id as string, spaceId: r.space_id as string,
    publicKey: r.public_key as string, legacy: r.legacy as boolean,
    userPrefix: (r.user_prefix as string | null | undefined) ?? (r.tenant as string), platform: r.platform === true,
  };
}

/** The user id inside the engine. Two tenants can both have "Administrator", so ids carry the tenant's user prefix
 *  (its name at registration, kept when it is renamed); the original single tenant keeps plain ids so its existing
 *  users, chats and Sticks stay theirs. Somebody whose name a deleted account had gets the next free id
 *  (FORMER_PEOPLE_TABLE_SQL). A Pulsar name holds no "/", so the number before it is never part of a name. */
export function engineUserId(t: Pick<Tenant, "userPrefix" | "legacy">, pulsarUser: string): string {
  const times = former.get(firstId(t, pulsarUser));
  const name = times ? `#${times}/${pulsarUser}` : pulsarUser;
  return t.legacy ? name : `${t.userPrefix}/${name}`;
}

const firstId = (t: Pick<Tenant, "userPrefix" | "legacy">, pulsarUser: string) => (t.legacy ? pulsarUser : `${t.userPrefix}/${pulsarUser}`);

/** SQL: an engine user id, or what follows its tenant's prefix, without the number of engineUserId. */
export const withoutTimesSql = (id: string) => `regexp_replace(${id}, '^#[0-9]+/', '')`;

/** The account of this name is deleted: whoever has the name next is somebody else. */
export async function nameIsFree(query: SqlQuery, t: Pick<Tenant, "userPrefix" | "legacy">, pulsarUser: string): Promise<void> {
  await ensureTenantsTable(query);
  const id = firstId(t, pulsarUser);
  const [now] = (await query(
    `INSERT INTO sticks_former_people (first_id, times) VALUES ($1, 1)
     ON CONFLICT (first_id) DO UPDATE SET times = sticks_former_people.times + 1, updated_at = now() RETURNING times`,
    [id],
  )) as Array<{ times: number }>;
  former.set(id, now?.times ?? (former.get(id) ?? 0) + 1);
}

/**
 * Whether this engine user is the platform's own owner. Pulsar names only them "Administrator" in the platform's own
 * business (core pulsar.engine_registration `_engine_person`), so anybody else who gets the owner's role there is not
 * (agent queue item 385), and an "Administrator" of another business isn't either.
 */
export function ownsPlatform(t: Pick<Tenant, "platform" | "userPrefix" | "legacy">, userId: string): boolean {
  return t.platform && userId === engineUserId(t, "Administrator");
}

/**
 * Whether a newly registering tenant is the platform's own: one of its names, and no platform tenant yet. Under one of
 * those names while another tenant already is the platform's own (the hub before its rename), it is refused, so the
 * hub's Sticks never end up beside a second, empty Sticks Platforms space.
 */
async function platformAtRegistration(query: SqlQuery, tenant: string): Promise<boolean> {
  if (!PLATFORM_TENANT_NAMES.includes(tenant)) return false;
  const current = (await query(`SELECT tenant FROM sticks_tenants WHERE platform`, [])) as Array<{ tenant: string }>;
  if (current[0]) {
    throw new TenantError(`the platform's own tenant is ${current[0].tenant}: rename it (sticks-org rename-tenant) rather than register ${tenant}`);
  }
  return true;
}

/** Refuses a tenant name or address that a renamed tenant used to have, or that another tenant's user ids start with. */
async function refuseTakenName(query: SqlQuery, tenant: string, site: string): Promise<void> {
  const renamed = (await query(`SELECT renamed_to FROM sticks_tenants_renamed WHERE tenant = $1 OR site = $2`, [tenant, site])) as Array<{
    renamed_to: string;
  }>;
  if (renamed[0]) throw new TenantError(`that tenant or site was renamed to ${renamed[0].renamed_to}; it cannot be registered again`);
  const prefixed = (await query(`SELECT tenant FROM sticks_tenants WHERE user_prefix = $1 AND tenant <> $1`, [tenant])) as unknown[];
  if (prefixed.length) throw new TenantError("that tenant name is in use by another tenant's users");
}

export async function newOrg(query: SqlQuery, company: string, now: Date): Promise<{ orgId: string; spaceId: string }> {
  const orgId = randomUUID();
  const spaceId = randomUUID();
  await query(`INSERT INTO organization (id, name, slug, "createdAt") VALUES ($1, $2, $3, $4)`, [orgId, spaceName(company), `${slugOf(company)}-${orgId.slice(0, 8)}`, now]);
  await query(`INSERT INTO spaces (id, "organizationId", name, "isDefault", "createdAt") VALUES ($1, $2, $3, true, $4)`, [spaceId, orgId, spaceName(company), now]);
  return { orgId, spaceId };
}

// A tenant's organization made at signup, before its Pulsar exists (Ray 2026-12-07: the onboarding Stick is born in
// the tenant's own organization on its server's engine, and stays as its chief of staff). Pulsar's first registration
// (registerTenant) adopts it instead of making a new one.
export const RESERVED_TENANTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_reserved_tenants (
  tenant text PRIMARY KEY,
  site text NOT NULL UNIQUE,
  org_id text NOT NULL UNIQUE,
  space_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

/** The organization reserved for a tenant (made once; the same tenant and site again return it). */
export async function reserveTenant(
  query: SqlQuery,
  input: { tenant: unknown; site: unknown; company: unknown },
  now: Date = new Date(),
): Promise<{ orgId: string; spaceId: string }> {
  const { tenant, site, company } = input;
  if (typeof tenant !== "string" || !NAME.test(tenant)) throw new TenantError("tenant is invalid");
  if (typeof site !== "string" || !NAME.test(site)) throw new TenantError("site is invalid");
  if (typeof company !== "string" || !company.trim()) throw new TenantError("company is required");
  await ensureTenantsTable(query);
  await query(RESERVED_TENANTS_TABLE_SQL, []);
  await refuseTakenName(query, tenant, site);
  const live = (await query(`SELECT tenant, site, org_id, space_id FROM sticks_tenants WHERE tenant = $1 OR site = $2`, [tenant, site])) as Array<Record<string, string>>;
  const held = live.length
    ? live
    : ((await query(`SELECT tenant, site, org_id, space_id FROM sticks_reserved_tenants WHERE tenant = $1 OR site = $2`, [tenant, site])) as Array<Record<string, string>>);
  if (held.length > 1 || (held[0] && (held[0].tenant !== tenant || held[0].site !== site))) {
    throw new TenantError("tenant or site already belongs to another tenant");
  }
  const h = held[0];
  if (h?.org_id && h.space_id) return { orgId: h.org_id, spaceId: h.space_id };
  const made = await newOrg(query, company, now);
  await query(`INSERT INTO sticks_reserved_tenants (tenant, site, org_id, space_id) VALUES ($1, $2, $3, $4)`, [tenant, site, made.orgId, made.spaceId]);
  return made;
}

/**
 * Adds a tenant, or returns it when it is already there (same site and same key). A tenant name or site already used by a
 * different tenant is refused, so one tenant can never take over another's organization.
 */
export async function registerTenant(
  query: SqlQuery,
  input: { tenant: unknown; site: unknown; company: unknown; publicKey: unknown },
  now: Date = new Date(),
): Promise<Tenant> {
  const { tenant, site, company, publicKey } = input;
  if (typeof tenant !== "string" || !NAME.test(tenant)) throw new TenantError("tenant is invalid");
  if (typeof site !== "string" || !NAME.test(site)) throw new TenantError("site is invalid");
  if (typeof company !== "string" || !company.trim()) throw new TenantError("company is required");
  if (typeof publicKey !== "string" || !/^[A-Za-z0-9+/=_-]{40,64}$/.test(publicKey)) throw new TenantError("public key is invalid");
  await ensureTenantsTable(query);
  const existing = (await query(`SELECT * FROM sticks_tenants WHERE tenant = $1 OR site = $2`, [tenant, site])) as Array<Record<string, unknown>>;
  if (existing.length > 1 || (existing[0] && (existing[0].tenant !== tenant || existing[0].site !== site))) {
    throw new TenantError("tenant or site already belongs to another tenant");
  }
  if (existing[0]) {
    // Create-only: the engine secret is shared by every tenant's Pulsar in one docker, so it must never be able to
    // replace another tenant's key. The same key again is a no-op; a different key is refused.
    if (existing[0].public_key !== publicKey) throw new TenantConflictError("this tenant already has a different key; registration cannot change it");
    return remember(toTenant(existing[0]));
  }
  await refuseTakenName(query, tenant, site);
  const platform = await platformAtRegistration(query, tenant);
  // The organization reserved at signup (its onboarding Stick is already there), else a new one.
  await query(RESERVED_TENANTS_TABLE_SQL, []);
  const reserved = (await query(`SELECT org_id, space_id FROM sticks_reserved_tenants WHERE tenant = $1 AND site = $2`, [tenant, site])) as Array<{
    org_id: string;
    space_id: string;
  }>;
  const { orgId, spaceId } = reserved[0] ? { orgId: reserved[0].org_id, spaceId: reserved[0].space_id } : await newOrg(query, company, now);
  if (reserved[0]) await query(`DELETE FROM sticks_reserved_tenants WHERE tenant = $1`, [tenant]);
  await query(
    `INSERT INTO sticks_tenants (tenant, site, org_id, space_id, public_key, user_prefix, platform) VALUES ($1,$2,$3,$4,$5,$1,$6)`,
    [tenant, site, orgId, spaceId, publicKey, platform],
  );
  return remember({ tenant, site, orgId, spaceId, publicKey, legacy: false, userPrefix: tenant, platform });
}

/** The one-tenant setup (STICKS_TENANT): registers it on its existing first organization, plain user ids. */
export async function registerLegacyTenant(query: SqlQuery, tenant: string, site: string, orgId: string, spaceId: string, publicKey: string): Promise<void> {
  await ensureTenantsTable(query);
  await query(
    `INSERT INTO sticks_tenants (tenant, site, org_id, space_id, public_key, legacy, user_prefix, platform) VALUES ($1,$2,$3,$4,$5,true,$1,$6)
     ON CONFLICT (tenant) DO UPDATE SET site = EXCLUDED.site, public_key = EXCLUDED.public_key`,
    [tenant, site, orgId, spaceId, publicKey, PLATFORM_TENANT_NAMES.includes(tenant)],
  );
  await loadTenants(query);
}

/** The tenant whose Pulsar site signed a token, or undefined. */
export async function tenantBySite(query: SqlQuery, site: string): Promise<Tenant | undefined> {
  await ensureTenantsTable(query);
  const rows = (await query(`SELECT * FROM sticks_tenants WHERE site = $1`, [site])) as Array<Record<string, unknown>>;
  return rows[0] ? toTenant(rows[0]) : undefined;
}

/**
 * The Pulsar site a Stick belongs to (many tenants, step 2): one Pulsar in the docker serves every tenant's site,
 * picked per request by the Host header (pulsar-site-fetch.ts), so each Stick's calls reach its own tenant's site and
 * never another's. Undefined when the Stick's organization is not a registered tenant (then the one-tenant default).
 */
export async function pulsarSiteForStick(query: SqlQuery, stickId: string): Promise<string | undefined> {
  await ensureTenantsTable(query);
  const rows = (await query(
    `SELECT t.site FROM bots b JOIN spaces s ON s.id = b."spaceId" JOIN sticks_tenants t ON t.org_id = s."organizationId" WHERE b.id = $1`,
    [stickId],
  )) as Array<{ site: string }>;
  return rows[0]?.site;
}

/** True when this engine serves tenants registered through POST /internal/tenants (a shared docker). */
export async function hasSharedTenants(query: SqlQuery): Promise<boolean> {
  await ensureTenantsTable(query);
  return ((await query(`SELECT 1 FROM sticks_tenants WHERE NOT legacy LIMIT 1`, [])) as unknown[]).length > 0;
}

/** The Pulsar site of the tenant a signed-in person belongs to (their active organisation, else their membership). */
export async function pulsarSiteForSession(query: SqlQuery, rawSessionToken: string): Promise<string | undefined> {
  await ensureTenantsTable(query);
  const rows = (await query(
    `SELECT t.site FROM session s
       LEFT JOIN member m ON m."userId" = s."userId"
       JOIN sticks_tenants t ON t.org_id = COALESCE(s."activeOrganizationId", m."organizationId")
      WHERE s.token = $1 LIMIT 1`,
    [rawSessionToken],
  )) as Array<{ site: string }>;
  return rows[0]?.site;
}
