// How long an invoice, a quote and an email take the owner by hand, and how many emails the Sticks sent: what the "Hours
// saved" on the Sticks app's report is made of (Ray 2026-12-25: "Yes, build all three"). The invoices and quotes are
// counted in the books (RokctAI/pay erp api.erp.week_score).
//
// No time is ever guessed: until the owner has set one there is none, and the report then shows no hours. Each business
// has its own times. Everybody in it may read them; only the owner sets them.
import { randomUUID } from "node:crypto";
import { zoneOr } from "./home.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

export const OWN_TIMES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_own_times (
  org_id text PRIMARY KEY,
  invoice integer NOT NULL,
  quote integer NOT NULL,
  email integer NOT NULL,
  set_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

/** One row per email a Stick sent. Never to whom, or what it said. */
export const SENT_MAIL_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_sent_mail (
  id text PRIMARY KEY,
  bot_id text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
)`;

export type Times = { invoice: number; quote: number; email: number };
/** Longer than a working day is a slip of the finger. */
const MOST_MINUTES = 480;

/** Minutes for each; 0 counts none of them. Undefined when one of the three isn't a whole number of minutes. Pure; tested. */
export function readTimes(body: unknown): Times | undefined {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const ok = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MOST_MINUTES;
  return ok(b.invoice) && ok(b.quote) && ok(b.email) ? { invoice: b.invoice, quote: b.quote, email: b.email } : undefined;
}

export async function saveTimes(query: SqlQuery, org: string, by: string, t: Times): Promise<void> {
  await ensureTable(query, OWN_TIMES_TABLE_SQL);
  await query(
    `INSERT INTO sticks_own_times (org_id, invoice, quote, email, set_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id) DO UPDATE SET invoice = $2, quote = $3, email = $4, set_by = $5, updated_at = now()`,
    [org, t.invoice, t.quote, t.email, by],
  );
}

/** Whether a tool call really sent an email, by what the mailbox answered. Pure; tested. */
export function mailWentOut(tool: string, result: unknown): boolean {
  // What Pulsar answers comes inside "message".
  const inside = (result as { message?: unknown } | null | undefined)?.message;
  const r = ((inside && typeof inside === "object" ? inside : result) ?? {}) as Record<string, unknown>;
  if (tool === "gmail_send") return typeof r.id === "string" && r.id !== "";
  if (tool === "email_send") return r.status === "sent";
  if (tool === "m365_send_mail") return r.sent === true;
  return false;
}

/** After every tool call of a Stick. A count that fails never gets in the way of the call. */
export async function noteMail(query: SqlQuery, stick: string, tool: string, result: unknown): Promise<void> {
  if (!mailWentOut(tool, result)) return;
  await ensureTable(query, SENT_MAIL_TABLE_SQL);
  await query(`INSERT INTO sticks_sent_mail (id, bot_id) VALUES ($1, $2)`, [randomUUID(), stick]);
}

export type OwnTimes = { times: Times | null; emails: number };

/** The business's times, and the emails its Sticks sent in the seven days that end on `until` (YYYY-MM-DD, today by default). */
export async function ownTimes(query: SqlQuery, org: string, until: string | undefined, tz: string | undefined): Promise<OwnTimes> {
  await ensureTable(query, OWN_TIMES_TABLE_SQL);
  await ensureTable(query, SENT_MAIL_TABLE_SQL);
  const zone = zoneOr(tz);
  const day = until && /^\d{4}-\d{2}-\d{2}$/.test(until) && !Number.isNaN(Date.parse(until)) ? until : new Intl.DateTimeFormat("sv-SE", { timeZone: zone }).format(new Date());
  const [times] = (await query(`SELECT invoice, quote, email FROM sticks_own_times WHERE org_id = $1`, [org])) as Times[];
  const [sent] = (await query(
    `SELECT count(*)::int AS n FROM sticks_sent_mail m JOIN bots b ON b.id = m.bot_id JOIN spaces s ON s.id = b."spaceId"
      WHERE s."organizationId" = $1 AND m.at >= ($2::date - 6)::timestamp AT TIME ZONE $3 AND m.at < ($2::date + 1)::timestamp AT TIME ZONE $3`,
    [org, day, zone],
  )) as Array<{ n: number }>;
  return { times: times ? { invoice: times.invoice, quote: times.quote, email: times.email } : null, emails: sent?.n ?? 0 };
}
