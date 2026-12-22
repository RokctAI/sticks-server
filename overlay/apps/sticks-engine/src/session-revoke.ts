// Breach containment for people's sessions (platformstack audit-logs/CONTAINMENT.md, lever 2). Removes every session
// of one user, or one session by its token, so the next request must sign in again. Only the engine secret may call
// it (POST /internal/sessions/revoke), never a tenant's caller key, so a compromised docker cannot end other sessions.
// With `site`, `user` is the person's name at that Pulsar site: Pulsar sends the two after a password reset (agent
// queue item 446), so the Sticks app is signed out too instead of staying in for the rest of the 12 hours.
import { createHash } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";
import { engineUserId, knownTenant, tenantBySite } from "./tenants.js";

export class SessionRevokeError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type RevokeTarget = { user?: unknown; token?: unknown; site?: unknown };

/** The engine's own user id for a person at a Pulsar site. Without a site, `user` is an engine id already. */
async function engineUser(query: SqlQuery, target: RevokeTarget): Promise<string> {
  const user = (target.user as string).trim();
  if (typeof target.site !== "string" || !target.site.trim()) return user;
  const site = target.site.trim();
  const tenant = knownTenant(site) ?? (await tenantBySite(query, site));
  if (!tenant) throw new SessionRevokeError("unknown site", 404);
  if (user.includes("/")) throw new SessionRevokeError("bad user", 400); // another tenant's ids carry a slash
  return engineUserId(tenant, user);
}

/** Deletes the matching sessions and returns how many went. Refuses a request that names neither. */
export async function revokeSessions(query: SqlQuery, target: RevokeTarget): Promise<number> {
  const hasUser = typeof target.user === "string" && target.user.trim() !== "";
  const hasToken = typeof target.token === "string" && target.token.trim() !== "";
  if (hasUser === hasToken) throw new SessionRevokeError("give exactly one of user or token", 400);
  const rows = hasUser
    ? ((await query(`DELETE FROM session WHERE "userId" = $1 RETURNING token`, [await engineUser(query, target)])) as unknown[])
    : ((await query(`DELETE FROM session WHERE token = $1 RETURNING token`, [(target.token as string).trim()])) as unknown[]);
  return rows.length;
}

/** The engine secret's hash is compared, never the secret itself, so a log of this check reveals nothing usable. */
export function bearerIs(header: string | undefined, secret: string | undefined): boolean {
  if (!header || !secret) return false;
  const want = `Bearer ${secret}`;
  return createHash("sha256").update(header).digest("hex") === createHash("sha256").update(want).digest("hex");
}
