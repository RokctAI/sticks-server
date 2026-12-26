// Company locale (Ray 2026-12-04: "pulsar set company country so for sa rules can't it check if company is in sa?").
// The company's country, currency and time zone come from Pulsar (Company.country, Company.default_currency,
// System Settings.time_zone), read by the role training pass (stick-training.ts) and kept per Stick. Role training
// loads a country's rule set only when it matches, and the calculator uses the time zone and that country's public
// holidays.
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

export type Locale = { country: string | null; countryName: string | null; currency: string | null; timeZone: string | null };
export const UNKNOWN_LOCALE: Locale = { country: null, countryName: null, currency: null, timeZone: null };

/** Countries with a rule set (roles/*.md "## <code>" sections and calculator holidays). Add the US here later. */
export const COUNTRY_NAMES: Record<string, string> = { ZA: "South Africa", US: "United States" };
const CODES: Record<string, string> = {
  "south africa": "ZA", za: "ZA", "republic of south africa": "ZA",
  "united states": "US", "united states of america": "US", us: "US", usa: "US",
};
export const DEFAULT_TIME_ZONE: Record<string, string> = { ZA: "Africa/Johannesburg" };

/** ISO code for a Pulsar country name, or null when we hold no rule set for it. */
export function countryCode(name: unknown): string | null {
  return typeof name === "string" ? (CODES[name.trim().toLowerCase()] ?? null) : null;
}

export const LOCALE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_locale (
  stick_id text PRIMARY KEY,
  body jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

export async function saveLocale(query: SqlQuery, stickId: string, locale: Locale): Promise<void> {
  await query(
    `INSERT INTO sticks_locale (stick_id, body) VALUES ($1, $2) ON CONFLICT (stick_id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`,
    [stickId, JSON.stringify(locale)],
  );
}

export async function readLocale(query: SqlQuery, stickId: string): Promise<Locale> {
  const rows = (await query(`SELECT body FROM sticks_locale WHERE stick_id = $1`, [stickId])) as Array<{ body: unknown }>;
  const b = rows[0]?.body;
  const o = (typeof b === "string" ? JSON.parse(b) : b) as Partial<Locale> | undefined;
  return o ? { ...UNKNOWN_LOCALE, ...o } : UNKNOWN_LOCALE;
}

/** The country of a space's business, as last read for any of its Sticks; null while it isn't known. */
export async function businessCountry(query: SqlQuery, spaceId: string): Promise<string | null> {
  try {
    await ensureTable(query, LOCALE_TABLE_SQL);
    const rows = (await query(
      `SELECT l.body->>'country' AS country FROM sticks_locale l JOIN bots b ON b.id = l.stick_id JOIN spaces s ON s.id = b."spaceId"
        WHERE s."organizationId" = (SELECT "organizationId" FROM spaces WHERE id = $1) AND l.body->>'country' IS NOT NULL
        ORDER BY l.updated_at DESC LIMIT 1`,
      [spaceId],
    )) as Array<{ country?: string }>;
    return rows[0]?.country ?? null;
  } catch (error) {
    // It only chooses a new Stick's name: the Stick is made all the same.
    console.error(JSON.stringify({ level: "warn", event: "business_country_not_read", error: String(error) }));
    return null;
  }
}
