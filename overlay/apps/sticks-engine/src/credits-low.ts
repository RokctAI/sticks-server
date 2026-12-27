// Ray, 2026-12-01: when credits go low, run the end-of-day summary into Engram early for the active chats, once per
// low event, so nothing is lost when the limit hits. The credits are the business's: its own balance is asked for, only
// its own chats are summarised, and it has its own marker (sticks_credit_low_org), which its own renewal clears so the
// next low event fires again. The chats go on: the summary is only written away, so a Stick that is in the middle of
// something still reads the last messages word for word (the end of the day does close them, end-of-day.ts).
import type { EndOfDayDeps } from "./end-of-day.js";
import type { CreditsTransport } from "./pulsar-credits.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable, schoolOfLessonOrg } from "./pulsar-link.js";

export const CREDIT_LOW_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_credit_low_org (
  org text PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now()
)`;
/** The marker before 2026-12-26: one row for every business on the engine. */
export const CREDIT_LOW_OLD_TABLE_SQL = `DROP TABLE IF EXISTS sticks_credit_low`;

async function ensureMarkers(query: SqlQuery): Promise<void> {
  await ensureTable(query, CREDIT_LOW_TABLE_SQL);
  await ensureTable(query, CREDIT_LOW_OLD_TABLE_SQL);
}

/** The organization whose credits a run in this space uses: its own, or the school's for a live lesson's host. */
export async function payingOrg(query: SqlQuery, spaceId: string): Promise<string | undefined> {
  const rows = (await query(`SELECT "organizationId" AS org FROM spaces WHERE id = $1`, [spaceId])) as Array<{ org: string }>;
  const own = rows[0]?.org;
  return own === undefined ? undefined : ((await schoolOfLessonOrg(query, own)) ?? own);
}

/**
 * Asks Pulsar for one business's balance; when it is low and this low event has not fired yet, marks it and runs
 * `summarise` for that business. Returns true when it fired. Pulsar unreachable or not low: nothing happens. Only one
 * caller wins the marker. A summary that could not start at all gives the marker back, so the next run tries again.
 */
export async function summariseOnceWhenLow(t: CreditsTransport, query: SqlQuery, org: string, summarise: (org: string) => Promise<unknown>): Promise<boolean> {
  const r = await t.call("/credits/balance", {}).catch(() => undefined);
  if (!r?.ok || r.low !== true) return false;
  await ensureMarkers(query);
  const won = (await query(`INSERT INTO sticks_credit_low_org (org) VALUES ($1) ON CONFLICT (org) DO NOTHING RETURNING org`, [org])) as unknown[];
  if (won.length === 0) return false;
  try {
    await summarise(org);
  } catch (error) {
    await clearLowMarker(query, org);
    throw error;
  }
  return true;
}

/** A business's credits renewed: its next low event fires again. No org: a bundled engine, which has one business. */
export async function clearLowMarker(query: SqlQuery, org?: string): Promise<void> {
  await ensureMarkers(query);
  if (org === undefined) await query(`DELETE FROM sticks_credit_low_org`, []);
  else await query(`DELETE FROM sticks_credit_low_org WHERE org = $1`, [org]);
}

/** How far a chat's messages are left out of what its Stick reads, and which round of the chat that is about. */
export type ChatWindow = { upToSeq: number | null; generation: number };

/**
 * The end-of-day steps for a business whose day goes on: the same summary, for its own chats, and each chat keeps the
 * messages its Stick reads. Upstream's summariser moves the cursor past them, so it is put back afterwards, unless the
 * chat was cleared meanwhile (a new generation).
 */
export function earlySummaryDeps(
  endOfDay: EndOfDayDeps,
  chats: {
    active: (day: string) => ReturnType<EndOfDayDeps["activeChats"]>;
    window: (chatId: string) => Promise<ChatWindow>;
    /** Puts the cursor back from `now` to `before`; nothing when either has changed since. */
    putBack: (chatId: string, now: ChatWindow, before: ChatWindow) => Promise<unknown>;
  },
): EndOfDayDeps {
  return {
    ...endOfDay,
    activeChats: chats.active,
    summarise: async (chatId, day) => {
      const before = await chats.window(chatId);
      try {
        return await endOfDay.summarise(chatId, day);
      } finally {
        const now = await chats.window(chatId);
        if (now.generation === before.generation && now.upToSeq !== before.upToSeq) await chats.putBack(chatId, now, before);
      }
    },
  };
}
