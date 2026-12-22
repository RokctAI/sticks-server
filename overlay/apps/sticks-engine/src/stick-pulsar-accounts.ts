// Stick Pulsar accounts (Ray 11-22: "in sticks a bot has account similar to human"; core#1627). Pulsar makes a Stick's
// account and the engine keeps its token: the 15-minute pass asks for it (stick-account-ensure.ts), and a new site
// hands over its first Stick's (POST /internal/sticks/:stick/pulsar-token). /run/secrets is read-only at run time, so
// the token is stored in our table encrypted with a key derived from the engine secret (AES-256-GCM).
// Caller: the proxy in engine.ts (/internal/pulsar/:area/:op) reads it.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";

export const STICK_TOKENS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_pulsar_tokens (
  stick_id text PRIMARY KEY,
  pulsar_user text NOT NULL,
  sealed text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

export const validStickId = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(s);

const keyFrom = (engineSecret: string) => createHash("sha256").update(`sticks-pulsar-tokens:${engineSecret}`).digest();

export function seal(token: string, engineSecret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyFrom(engineSecret), iv);
  const body = Buffer.concat([c.update(token, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64")).join(".");
}

export function unseal(sealed: string, engineSecret: string): string {
  const [iv, tag, body] = sealed.split(".").map((p) => Buffer.from(p, "base64"));
  const d = createDecipheriv("aes-256-gcm", keyFrom(engineSecret), iv!);
  d.setAuthTag(tag!);
  return Buffer.concat([d.update(body!), d.final()]).toString("utf8");
}

export async function saveStickToken(query: SqlQuery, stickId: string, pulsarUser: string, token: string, engineSecret: string): Promise<void> {
  await query(
    `INSERT INTO sticks_pulsar_tokens (stick_id, pulsar_user, sealed) VALUES ($1,$2,$3)
     ON CONFLICT (stick_id) DO UPDATE SET pulsar_user = EXCLUDED.pulsar_user, sealed = EXCLUDED.sealed, updated_at = now()`,
    [stickId, pulsarUser, seal(token, engineSecret)],
  );
}

/** The Stick's Pulsar token, or undefined when it has no account yet. */
export async function stickToken(query: SqlQuery, stickId: string, engineSecret: string): Promise<string | undefined> {
  const rows = (await query(`SELECT sealed FROM sticks_pulsar_tokens WHERE stick_id = $1`, [stickId])) as Array<{ sealed: string }>;
  if (!rows[0]) return undefined;
  try {
    return unseal(rows[0].sealed, engineSecret);
  } catch {
    // The engine secret changed, so the sealed token can't be opened: treat as no account so an admin can re-run setup.
    return undefined;
  }
}
