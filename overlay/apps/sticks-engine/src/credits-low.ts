// Ray, 2026-12-01: when credits go low, run the end-of-day summary into Engram early for the active chats, once per
// low event, so nothing is lost when the limit hits. A one-row marker (sticks_credit_low) makes it fire once; the
// renewal clears it so the next low event fires again.
import type { CreditsTransport } from "./pulsar-credits.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export const CREDIT_LOW_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_credit_low (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  at timestamptz NOT NULL DEFAULT now()
)`;

/**
 * Asks Pulsar for the balance; when it is low and this low event has not fired yet, marks it and runs `summarise`.
 * Returns true when it fired. Pulsar unreachable or not low: nothing happens. Only one caller wins the marker.
 */
export async function summariseOnceWhenLow(t: CreditsTransport, query: SqlQuery, summarise: () => Promise<unknown>): Promise<boolean> {
  const r = await t.call("/credits/balance", {}).catch(() => undefined);
  if (!r?.ok || r.low !== true) return false;
  await query(CREDIT_LOW_TABLE_SQL, []);
  const won = (await query(`INSERT INTO sticks_credit_low (id) VALUES (1) ON CONFLICT (id) DO NOTHING RETURNING id`, [])) as unknown[];
  if (won.length === 0) return false;
  await summarise();
  return true;
}

/** Credits renewed: the next low event fires again. */
export async function clearLowMarker(query: SqlQuery): Promise<void> {
  await query(CREDIT_LOW_TABLE_SQL, []);
  await query(`DELETE FROM sticks_credit_low`, []);
}
