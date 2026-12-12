// Many tenants in one engine (Ray 11-22: "A shared docker means all tenants will use that same rakazo that is
// inside their docker"). Each tenant is its own upstream organization with its own default space; upstream's
// per-space row-level security and membership keep tenants apart. A tenant is found at sign-in from the Pulsar
// site that signed the token. Callers: Pulsar's first start registers its tenant (POST /internal/tenants, engine
// secret); the front door looks the signer up on every sign-in. The tenant given by STICKS_TENANT (the one
// engine-per-tenant setup) is registered at boot, so existing dockers keep working unchanged.
import { randomUUID } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";
import { slugOf, spaceName } from "./first-boot.js";

export const TENANTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_tenants (
  tenant text PRIMARY KEY,
  site text NOT NULL UNIQUE,
  org_id text NOT NULL UNIQUE,
  space_id text NOT NULL,
  public_key text NOT NULL,
  legacy boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

export type Tenant = { tenant: string; site: string; orgId: string; spaceId: string; publicKey: string; legacy: boolean };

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

/** Fills the in-memory list from the database; called once at start. */
export async function loadTenants(query: SqlQuery): Promise<number> {
  await query(TENANTS_TABLE_SQL, []);
  const rows = (await query(`SELECT * FROM sticks_tenants`, [])) as Array<Record<string, unknown>>;
  bySite.clear();
  for (const r of rows) remember(toTenant(r));
  return bySite.size;
}

/** The tenant whose Pulsar site signed a token, from memory only. */
export function knownTenant(site: string): Tenant | undefined {
  return bySite.get(site);
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function toTenant(r: Record<string, unknown>): Tenant {
  return {
    tenant: r.tenant as string, site: r.site as string, orgId: r.org_id as string, spaceId: r.space_id as string,
    publicKey: r.public_key as string, legacy: r.legacy as boolean,
  };
}

/** The user id inside the engine. Two tenants can both have "Administrator", so ids carry the tenant;
 *  the original single tenant keeps plain ids so its existing users, chats and Sticks stay theirs. */
export function engineUserId(t: Pick<Tenant, "tenant" | "legacy">, pulsarUser: string): string {
  return t.legacy ? pulsarUser : `${t.tenant}/${pulsarUser}`;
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
  await query(TENANTS_TABLE_SQL, []);
  await query(RESERVED_TENANTS_TABLE_SQL, []);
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
  await query(TENANTS_TABLE_SQL, []);
  const existing = (await query(`SELECT * FROM sticks_tenants WHERE tenant = $1 OR site = $2`, [tenant, site])) as Array<Record<string, unknown>>;
  if (existing.length > 1 || (existing[0] && (existing[0].tenant !== tenant || existing[0].site !== site))) {
    throw new TenantError("tenant or site already belongs to another tenant");
  }
  if (existing[0]) {
    // Create-only: the engine secret is shared by every tenant's Pulsar in one docker, so it must never be able to
    // replace another tenant's key. The same key again is a no-op; a different key is refused.
    if (existing[0].public_key !== publicKey) throw new TenantConflictError("this tenant already has a different key; registration cannot change it");
    // The company's name follows Pulsar's: the hub's organization was made as "Sticks" before its company became
    // "Sticks Platforms", and the app showed the old name under each Stick (Ray, 2026-12-12).
    const name = spaceName(company);
    await query(`UPDATE organization SET name = $2 WHERE id = $1 AND name <> $2`, [existing[0].org_id, name]);
    await query(`UPDATE spaces SET name = $2 WHERE id = $1 AND name <> $2`, [existing[0].space_id, name]);
    return remember(toTenant(existing[0]));
  }
  // The organization reserved at signup (its onboarding Stick is already there), else a new one.
  await query(RESERVED_TENANTS_TABLE_SQL, []);
  const reserved = (await query(`SELECT org_id, space_id FROM sticks_reserved_tenants WHERE tenant = $1 AND site = $2`, [tenant, site])) as Array<{
    org_id: string;
    space_id: string;
  }>;
  const { orgId, spaceId } = reserved[0] ? { orgId: reserved[0].org_id, spaceId: reserved[0].space_id } : await newOrg(query, company, now);
  if (reserved[0]) await query(`DELETE FROM sticks_reserved_tenants WHERE tenant = $1`, [tenant]);
  await query(
    `INSERT INTO sticks_tenants (tenant, site, org_id, space_id, public_key) VALUES ($1,$2,$3,$4,$5)`,
    [tenant, site, orgId, spaceId, publicKey],
  );
  return remember({ tenant, site, orgId, spaceId, publicKey, legacy: false });
}

/** The one-tenant setup (STICKS_TENANT): registers it on its existing first organization, plain user ids. */
export async function registerLegacyTenant(query: SqlQuery, tenant: string, site: string, orgId: string, spaceId: string, publicKey: string): Promise<void> {
  await query(TENANTS_TABLE_SQL, []);
  await query(
    `INSERT INTO sticks_tenants (tenant, site, org_id, space_id, public_key, legacy) VALUES ($1,$2,$3,$4,$5,true)
     ON CONFLICT (tenant) DO UPDATE SET site = EXCLUDED.site, public_key = EXCLUDED.public_key`,
    [tenant, site, orgId, spaceId, publicKey],
  );
  await loadTenants(query);
}

/** The tenant whose Pulsar site signed a token, or undefined. */
export async function tenantBySite(query: SqlQuery, site: string): Promise<Tenant | undefined> {
  await query(TENANTS_TABLE_SQL, []);
  const rows = (await query(`SELECT * FROM sticks_tenants WHERE site = $1`, [site])) as Array<Record<string, unknown>>;
  return rows[0] ? toTenant(rows[0]) : undefined;
}

/**
 * The Pulsar site a Stick belongs to (many tenants, step 2): one Pulsar in the docker serves every tenant's site,
 * picked per request by the Host header (pulsar-site-fetch.ts), so each Stick's calls reach its own tenant's site and
 * never another's. Undefined when the Stick's organization is not a registered tenant (then the one-tenant default).
 */
export async function pulsarSiteForStick(query: SqlQuery, stickId: string): Promise<string | undefined> {
  await query(TENANTS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT t.site FROM bots b JOIN spaces s ON s.id = b."spaceId" JOIN sticks_tenants t ON t.org_id = s."organizationId" WHERE b.id = $1`,
    [stickId],
  )) as Array<{ site: string }>;
  return rows[0]?.site;
}

/** True when this engine serves tenants registered through POST /internal/tenants (a shared docker). */
export async function hasSharedTenants(query: SqlQuery): Promise<boolean> {
  await query(TENANTS_TABLE_SQL, []);
  return ((await query(`SELECT 1 FROM sticks_tenants WHERE NOT legacy LIMIT 1`, [])) as unknown[]).length > 0;
}

/** The Pulsar site of the tenant a signed-in person belongs to (their active organisation, else their membership). */
export async function pulsarSiteForSession(query: SqlQuery, rawSessionToken: string): Promise<string | undefined> {
  await query(TENANTS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT t.site FROM session s
       LEFT JOIN member m ON m."userId" = s."userId"
       JOIN sticks_tenants t ON t.org_id = COALESCE(s."activeOrganizationId", m."organizationId")
      WHERE s.token = $1 LIMIT 1`,
    [rawSessionToken],
  )) as Array<{ site: string }>;
  return rows[0]?.site;
}
