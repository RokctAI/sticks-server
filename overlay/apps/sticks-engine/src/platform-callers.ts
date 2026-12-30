// Platform administrators' Pulsar calls on the one Pulsar site (agent queue item 130). A platform administrator lives
// outside every business and signs in to Pulsar at the platform address only (Ray 2026-12-19); a business's address
// never takes their token. For each business they link, the engine token they sign in here with also names that
// platform address (core pulsar.engine_registration, `platform_site`, inside the signed body). The engine keeps it per
// engine user, so the person gateway can send their calls there with the business named in X-Pulsar-Space, and Pulsar
// checks on every call that the business is still on their list (core pulsar.space_calls).
// Anyone else's token names no platform address, and their calls go to their business's own address as before.
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { NAME } from "./tenants.js";

/** The header Pulsar reads the business from, at the platform address only. */
export const SPACE_HEADER = "x-pulsar-space";

export const PLATFORM_CALLERS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_platform_caller (
  user_id text PRIMARY KEY,
  platform_site text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

/** The platform address a token's body names, or undefined. Call it only with an envelope whose signature was checked. */
export function platformSiteIn(envelope: unknown): string | undefined {
  const site = (envelope as { body?: { platform_site?: unknown } } | null)?.body?.platform_site;
  return typeof site === "string" && NAME.test(site) ? site : undefined;
}

/** Notes at sign-in where this user's Pulsar calls go; a sign-in that names no platform address clears an older note. */
export async function notePlatformCaller(query: SqlQuery, userId: string, platformSite: string | undefined): Promise<void> {
  if (!platformSite) {
    await query(`DELETE FROM sticks_platform_caller WHERE user_id = $1`, [userId]);
    return;
  }
  await query(
    `INSERT INTO sticks_platform_caller (user_id, platform_site) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET platform_site = EXCLUDED.platform_site, updated_at = now()`,
    [userId, platformSite],
  );
}

/** For a platform administrator's session: the platform address, and the business (Pulsar's key for it) the session is in. */
export async function platformCallerOf(query: SqlQuery, rawSession: string): Promise<{ platformSite: string; business: string } | undefined> {
  const rows = (await query(
    `SELECT p.platform_site, t.tenant FROM session s
       JOIN sticks_platform_caller p ON p.user_id = s."userId"
       JOIN sticks_tenants t ON t.org_id = s."activeOrganizationId"
      WHERE s.token = $1 LIMIT 1`,
    [rawSession],
  )) as Array<{ platform_site: string; tenant: string }>;
  return rows[0] ? { platformSite: rows[0].platform_site, business: rows[0].tenant } : undefined;
}

/** Whether this engine user came in from the platform address: a platform administrator, in a business on their own list. */
export async function isPlatformCaller(query: SqlQuery, userId: string): Promise<boolean> {
  await ensureTable(query, PLATFORM_CALLERS_TABLE_SQL);
  return ((await query(`SELECT 1 FROM sticks_platform_caller WHERE user_id = $1`, [userId])) as unknown[]).length > 0;
}
