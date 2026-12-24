// The company's name comes from Pulsar only (Ray, 2026-12-12: "why server don't use one from pulsar?"). The engine's
// organization row needs a name of its own (upstream schema), but that copy was set once at registration and went stale:
// the hub's showed "Sticks" after its company became "Sticks Platforms". The app shows this answer instead. A space
// has to have a name in upstream's own list, which home shows, so ensureSpaceNames keeps that one like Pulsar's. A short in-memory cache keeps the Stick page from asking Pulsar on every open.
import { spaceName } from "./first-boot.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { pulsarCall, targetForOrg, type PulsarTarget } from "./pulsar-link.js";

const TTL_MS = 5 * 60_000;
const cache = new Map<string, { name: string; at: number }>();

export type CompanyCall = (target: PulsarTarget) => Promise<Record<string, unknown>>;

/** The tenant's company name from its own Pulsar, or "" when Pulsar has none or cannot be reached. */
export async function companyName(query: SqlQuery, org: string, secret: string, call?: CompanyCall, now = Date.now()): Promise<string> {
  const hit = cache.get(org);
  if (hit && now - hit.at < TTL_MS) return hit.name;
  const target = await targetForOrg(query, org);
  if (!target) return "";
  const send: CompanyCall = call ?? ((t) => pulsarCall(t, "/company", secret, {}, 5_000));
  try {
    const answer = await send(target);
    const name = answer.ok === true && typeof answer.name === "string" ? answer.name.trim() : "";
    cache.set(org, { name, at: now });
    return name;
  } catch {
    return hit?.name ?? "";
  }
}

/**
 * Gives each business's first space its company's name (Ray 2026-12-24: "in space it wrote sticks not sticks
 * platforms"). Registration gives the organization and the space one name, and an owner who renames the space changes
 * only the space's, so a space whose name differs from its organization's was named by its owner and is left alone.
 * Returns how many were changed.
 */
export async function ensureSpaceNames(query: SqlQuery, secret: string, call?: CompanyCall): Promise<number> {
  const rows = (await query(
    `SELECT t.org_id AS org, s.id AS space, s.name FROM sticks_tenants t
       JOIN spaces s ON s.id = t.space_id JOIN organization o ON o.id = t.org_id
      WHERE s.name = o.name AND s."deletingAt" IS NULL`,
    [],
  )) as Array<{ org: string; space: string; name: string }>;
  let changed = 0;
  for (const row of rows) {
    const company = await companyName(query, row.org, secret, call);
    if (!company || spaceName(company) === row.name) continue;
    // Both in one statement, so they never differ because of us; not when the owner renamed it meanwhile.
    const done = (await query(
      `WITH named AS (UPDATE spaces SET name = $3 WHERE id = $2 AND name = $4 RETURNING id)
       UPDATE organization SET name = $3 WHERE id = $1 AND EXISTS (SELECT 1 FROM named) RETURNING id`,
      [row.org, row.space, spaceName(company), row.name],
    )) as unknown[];
    changed += done.length;
  }
  return changed;
}

/** For tests. */
export function forgetCompanyNames(): void {
  cache.clear();
}
