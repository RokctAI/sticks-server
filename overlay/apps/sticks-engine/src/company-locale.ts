// Company locale (Ray 2026-12-04: "pulsar set company country so for sa rules can't it check if company is in sa?").
// The company's country, currency and time zone come from Pulsar (Company.country, Company.default_currency,
// System Settings.time_zone). Role training loads a country's rule set only when it matches, and the calculator
// uses the time zone and that country's public holidays. Kept per Stick, read when its account is set up.
import type { SqlQuery } from "./plugin-draft-store.js";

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

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

async function getJson(fetcher: Fetch, url: string, token: string): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await fetcher(url, { method: "GET", headers: { authorization: `token ${token}` } });
    if (!res.ok) return undefined;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Reads the company's locale from Pulsar. Anything missing stays null; it never throws. */
export async function fetchLocale(fetcher: Fetch, pulsarUrl: string, token: string): Promise<Locale> {
  const fields = encodeURIComponent(JSON.stringify(["country", "default_currency"]));
  const company = await getJson(fetcher, `${pulsarUrl}/api/resource/Company?fields=${fields}&limit_page_length=1`, token);
  const row = Array.isArray(company?.data) ? (company!.data[0] as Record<string, unknown> | undefined) : undefined;
  const sys = await getJson(fetcher, `${pulsarUrl}/api/resource/System%20Settings/System%20Settings`, token);
  const sysRow = (sys?.data ?? {}) as Record<string, unknown>;
  const countryName = typeof row?.country === "string" && row.country.trim() ? row.country.trim() : null;
  const country = countryCode(countryName);
  const tz = typeof sysRow.time_zone === "string" && sysRow.time_zone.trim() ? sysRow.time_zone.trim() : null;
  return {
    country,
    countryName,
    currency: typeof row?.default_currency === "string" && row.default_currency.trim() ? row.default_currency.trim() : null,
    timeZone: tz ?? (country ? (DEFAULT_TIME_ZONE[country] ?? null) : null),
  };
}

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
