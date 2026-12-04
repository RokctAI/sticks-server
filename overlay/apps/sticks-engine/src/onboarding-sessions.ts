// Onboarding in the hub's engine (Ray, 4 Dec: "Onboarding sticks need to be in hub, in hub's engine"). The hub's
// engine serves many signups at once, so the single-token store in hub-onboarding.ts (one row per engine) is not
// enough: each onboarding session gets its own Stick and its own hub onboarding token, found by a random key.
// The key goes in the session's tool paths (/internal/onboarding/s/<key>/<tool>), so a tool call reaches the hub
// with that session's token only. Nothing here keeps the tenant's answers: the hub keeps them and hands them over.
import { randomBytes } from "node:crypto";

import { OnboardingError } from "./hub-onboarding.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export const ONBOARDING_SESSIONS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_onboarding_sessions (
  key text PRIMARY KEY,
  token text NOT NULL UNIQUE,
  stick_id text,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

export const validSessionKey = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{32,64}$/.test(s);

/** Starts (or, for a token seen before, finds) an onboarding session. Returns its key. */
export async function openOnboardingSession(query: SqlQuery, token: unknown): Promise<string> {
  if (typeof token !== "string" || !token.trim() || token.length > 512) throw new OnboardingError("onboarding_token must be a string", 400);
  await query(ONBOARDING_SESSIONS_TABLE_SQL, []);
  const found = (await query(`SELECT key FROM sticks_onboarding_sessions WHERE token = $1`, [token.trim()])) as Array<{ key: string }>;
  if (found[0]) return found[0].key;
  const key = randomBytes(24).toString("base64url");
  await query(`INSERT INTO sticks_onboarding_sessions (key, token) VALUES ($1, $2)`, [key, token.trim()]);
  return key;
}

export async function setSessionStick(query: SqlQuery, key: string, stickId: string): Promise<void> {
  await query(`UPDATE sticks_onboarding_sessions SET stick_id = $2 WHERE key = $1`, [key, stickId]);
}

export async function sessionByKey(query: SqlQuery, key: unknown): Promise<{ token: string; stickId?: string } | undefined> {
  if (!validSessionKey(key)) return undefined;
  await query(ONBOARDING_SESSIONS_TABLE_SQL, []);
  const rows = (await query(`SELECT token, stick_id FROM sticks_onboarding_sessions WHERE key = $1`, [key])) as Array<{ token: string; stick_id: string | null }>;
  return rows[0] ? { token: rows[0].token, stickId: rows[0].stick_id ?? undefined } : undefined;
}

/** Forgets a finished session, so its key stops working. */
export async function closeOnboardingSession(query: SqlQuery, key: string): Promise<void> {
  await query(`DELETE FROM sticks_onboarding_sessions WHERE key = $1`, [key]);
}

/** The tool paths for one session: the plugin document for that session's Stick. */
export function sessionToolPaths(key: string): Record<"state" | "save-answer" | "finish", string> {
  return {
    state: `/internal/onboarding/s/${key}/state`,
    "save-answer": `/internal/onboarding/s/${key}/save-answer`,
    finish: `/internal/onboarding/s/${key}/finish`,
  };
}
