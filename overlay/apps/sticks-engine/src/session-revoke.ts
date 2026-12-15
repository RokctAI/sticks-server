// Breach containment for people's sessions (platformstack audit-logs/CONTAINMENT.md, lever 2). Removes every session
// of one user, or one session by its token, so the next request must sign in again. Only the engine secret may call
// it (POST /internal/sessions/revoke), never a tenant's caller key, so a compromised docker cannot end other sessions.
import { createHash } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";

export class SessionRevokeError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type RevokeTarget = { user?: unknown; token?: unknown };

/** Deletes the matching sessions and returns how many went. Refuses a request that names neither. */
export async function revokeSessions(query: SqlQuery, target: RevokeTarget): Promise<number> {
  const hasUser = typeof target.user === "string" && target.user.trim() !== "";
  const hasToken = typeof target.token === "string" && target.token.trim() !== "";
  if (hasUser === hasToken) throw new SessionRevokeError("give exactly one of user or token", 400);
  const rows = hasUser
    ? ((await query(`DELETE FROM session WHERE "userId" = $1 RETURNING token`, [(target.user as string).trim()])) as unknown[])
    : ((await query(`DELETE FROM session WHERE token = $1 RETURNING token`, [(target.token as string).trim()])) as unknown[]);
  return rows.length;
}

/** The engine secret's hash is compared, never the secret itself, so a log of this check reveals nothing usable. */
export function bearerIs(header: string | undefined, secret: string | undefined): boolean {
  if (!header || !secret) return false;
  const want = `Bearer ${secret}`;
  return createHash("sha256").update(header).digest("hex") === createHash("sha256").update(want).digest("hex");
}
