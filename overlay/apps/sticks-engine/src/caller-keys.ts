// Caller keys for the shared engine (one engine per server, Ray 2026-12-07). Tenant dockers never see the engine's own
// secret or any of its other secrets. The server agent mints one caller key per tenant docker (POST
// /internal/callers, engine secret) and gives it to that docker only. A caller key:
// - may call only the routes a tenant's Pulsar needs (CALLER_ROUTES), and only for a site bound to it;
// - registers a site only where the engine pre-bound it to that docker (POST /internal/callers/sites, engine secret):
//   a docker cannot claim a site that is not set up for it, and a site bound to another key is refused;
// - is what the engine sends back when it calls that site's Pulsar (siteKey), so each docker checks the engine with
//   its own key, not a shared one.
// Keys are stored hashed for lookup and in full for the engine's calls out (the engine's database is the engine's
// alone; anyone who can read it already holds every tenant's data).
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";

export const CALLERS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_callers (
  name text PRIMARY KEY,
  key_hash text NOT NULL UNIQUE,
  key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)`;
export const CALLER_SITES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_caller_sites (
  site text PRIMARY KEY,
  caller text NOT NULL,
  bound_at timestamptz NOT NULL DEFAULT now()
)`;

const NAME_RE = /^[A-Za-z0-9_.-]{1,120}$/;
const hashOf = (key: string) => createHash("sha256").update(key).digest("hex");

export class CallerKeyError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409) {
    super(message);
  }
}

async function ensure(query: SqlQuery) {
  await query(CALLERS_TABLE_SQL, []);
  await query(CALLER_SITES_TABLE_SQL, []);
}

/** A new key for a caller (a tenant docker), replacing its old one. Returned once; only its hash is looked up. */
export async function mintCaller(query: SqlQuery, name: unknown): Promise<string> {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new CallerKeyError("name is invalid", 400);
  await ensure(query);
  const key = `sck_${randomBytes(32).toString("base64url")}`;
  await query(
    `INSERT INTO sticks_callers (name, key_hash, key) VALUES ($1, $2, $3)
     ON CONFLICT (name) DO UPDATE SET key_hash = EXCLUDED.key_hash, key = EXCLUDED.key, created_at = now()`,
    [name, hashOf(key), key],
  );
  return key;
}

/**
 * Revokes one caller's key at once (breach containment, platformstack audit-logs/CONTAINMENT.md). The key row goes, so
 * the docker's next call is refused; its site bindings stay, so the docker can be re-keyed without re-binding.
 * Returns false when no such caller exists.
 */
export async function revokeCaller(query: SqlQuery, name: unknown): Promise<boolean> {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new CallerKeyError("name is invalid", 400);
  await ensure(query);
  const rows = (await query(`DELETE FROM sticks_callers WHERE name = $1 RETURNING name`, [name])) as Array<{ name: string }>;
  return rows.length > 0;
}

/** The caller a bearer key belongs to, or undefined. */
export async function callerOfKey(query: SqlQuery, key: string): Promise<string | undefined> {
  if (!key.startsWith("sck_")) return undefined;
  await ensure(query);
  const rows = (await query(`SELECT name FROM sticks_callers WHERE key_hash = $1`, [hashOf(key)])) as Array<{ name: string }>;
  return rows[0]?.name;
}

/** The caller a site is bound to, or undefined. */
export async function callerOfSite(query: SqlQuery, site: string): Promise<string | undefined> {
  await ensure(query);
  const rows = (await query(`SELECT caller FROM sticks_caller_sites WHERE site = $1`, [site])) as Array<{ caller: string }>;
  return rows[0]?.caller;
}

/**
 * Pre-binds a site to a caller (engine secret only, before the docker registers it). A site another caller holds is
 * refused; binding it again to the same caller changes nothing.
 */
export async function preBindSite(query: SqlQuery, caller: unknown, site: unknown): Promise<void> {
  if (typeof caller !== "string" || !NAME_RE.test(caller)) throw new CallerKeyError("caller is invalid", 400);
  if (typeof site !== "string" || !site.trim()) throw new CallerKeyError("site is required", 400);
  await ensure(query);
  const known = (await query(`SELECT 1 FROM sticks_callers WHERE name = $1`, [caller])) as unknown[];
  if (!known.length) throw new CallerKeyError("unknown caller", 404);
  const held = await callerOfSite(query, site.trim().toLowerCase());
  if (held !== undefined && held !== caller) throw new CallerKeyError("this site belongs to another docker", 403);
  if (held === undefined) await query(`INSERT INTO sticks_caller_sites (site, caller) VALUES ($1, $2) ON CONFLICT (site) DO NOTHING`, [site.trim().toLowerCase(), caller]);
}

/** Moves a site to another caller (the server agent, after a move restore; engine secret only). */
export async function rebindSite(query: SqlQuery, caller: unknown, site: string): Promise<void> {
  if (typeof caller !== "string" || !NAME_RE.test(caller)) throw new CallerKeyError("caller is invalid", 400);
  await ensure(query);
  const known = (await query(`SELECT 1 FROM sticks_callers WHERE name = $1`, [caller])) as unknown[];
  if (!known.length) throw new CallerKeyError("unknown caller", 404);
  await query(
    `INSERT INTO sticks_caller_sites (site, caller) VALUES ($1, $2) ON CONFLICT (site) DO UPDATE SET caller = EXCLUDED.caller, bound_at = now()`,
    [site, caller],
  );
}

/** The key the engine sends when it calls a site's Pulsar, or undefined (then the engine's own secret). */
export async function siteKey(query: SqlQuery, site: string): Promise<string | undefined> {
  await ensure(query);
  const rows = (await query(
    `SELECT c.key FROM sticks_caller_sites s JOIN sticks_callers c ON c.name = s.caller WHERE s.site = $1`,
    [site],
  )) as Array<{ key: string }>;
  return rows[0]?.key;
}

/** How a caller's request names its site. `bind` is true only for registration. */
type SiteOf = (req: { method: string; path: string; query: (k: string) => string | undefined; body: Record<string, unknown> }) =>
  | { site?: string; stick?: string; bind?: boolean }
  | undefined;
const bodySite = (b: Record<string, unknown>) => (typeof b.site === "string" ? b.site.trim().toLowerCase() : undefined);

/** The only routes a caller key may use, each with where its site comes from. Everything else is refused. */
export const CALLER_ROUTES: Array<{ method: string; path: RegExp; site: SiteOf }> = [
  { method: "POST", path: /^\/internal\/tenants$/, site: (r) => ({ site: bodySite(r.body), bind: true }) },
  { method: "POST", path: /^\/internal\/features$/, site: (r) => ({ site: bodySite(r.body) }) },
  { method: "GET", path: /^\/internal\/features$/, site: (r) => ({ site: r.query("site")?.trim().toLowerCase() }) },
  { method: "POST", path: /^\/internal\/users\/(delete|leave)$/, site: (r) => ({ site: bodySite(r.body) }) },
  { method: "POST", path: /^\/internal\/credits\/renewed$/, site: (r) => ({ site: bodySite(r.body) }) },
  { method: "POST", path: /^\/internal\/rooms\/(question|job|note)$/, site: (r) => ({ site: bodySite(r.body) }) },
  { method: "POST", path: /^\/internal\/briefings\/(ask|read)$/, site: (r) => ({ site: bodySite(r.body) }) },
  { method: "POST", path: /^\/internal\/wakes$/, site: (r) => ({ site: bodySite(r.body) }) },
  { method: "POST", path: /^\/internal\/lessons\/(start|end|signin)$/, site: (r) => ({ site: bodySite(r.body) }) },
  { method: "POST", path: /^\/internal\/sticks\/[A-Za-z0-9_-]{1,64}\/pulsar-token$/, site: (r) => ({ stick: r.path.split("/")[3] }) },
];

/**
 * Decides a caller key's request: the route must be listed and its site (or its Stick's site) bound to this caller.
 * Registration binds an unbound site. Throws CallerKeyError when refused.
 */
export async function authorizeCaller(
  query: SqlQuery,
  caller: string,
  req: Parameters<SiteOf>[0],
  siteOfStick: (stick: string) => Promise<string | undefined>,
): Promise<void> {
  const route = CALLER_ROUTES.find((r) => r.method === req.method && r.path.test(req.path));
  if (!route) throw new CallerKeyError("this key may not call this route", 403);
  const named = route.site(req) ?? {};
  const site = named.stick !== undefined ? await siteOfStick(named.stick) : named.site;
  if (!site) throw new CallerKeyError("a caller key must name its site", 403);
  // Registration: only a site pre-bound to this docker. Nothing is bound from the caller's own request.
  if ((await callerOfSite(query, site)) !== caller) {
    throw new CallerKeyError(named.bind ? "this site is not set up for this docker" : "this site belongs to another docker", 403);
  }
}

/** The request a caller key was let in for: bearerMatches accepts that bearer for that request only. */
export const callerScope = new AsyncLocalStorage<{ bearer: string }>();
