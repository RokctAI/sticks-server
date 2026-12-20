// Overtime (Ray 2026-12-20: Sticks given working hours refused jobs given after them; "Can't we give them
// overtime? ... if reaching end of working hours while still have work they don't down tools but ask for overtime or
// decide to take overtime and continue"). Ray said yes to this design:
//   1. A job a person gives a Stick outside its hours is approved overtime: the Stick does it (the duty tool says so),
//      and keep-going carries it on, as long as the person's last word in that chat is under the overtime limit old.
//   2. Work still running when the working day ends is finished, up to the limit after closing (2 hours unless the
//      business sets its own, sticks_company_hours.overtime_minutes), instead of stopping mid-job.
//   3. Past the limit the Stick is told once to ask whoever gave it the work (the owner in the chat, else its manager)
//      whether to keep going, and it waits. The person's yes is a new word in the chat, which starts the limit again.
//   4. Every stretch of overtime is written down per Stick (sticks_overtime: chat, why, from when to when, whether it
//      asked), for GET /internal/overtime.
// Routines that were only scheduled still skip outside hours (the routine gate in engine.ts is unchanged), and a Stick
// the owner put off duty gets no overtime: that is the owner's stop, not the end of a working day.
import { randomUUID } from "node:crypto";
import { COMPANY_HOURS_TABLE_SQL, dutyState, type DutyStore, type Hours, withinHours } from "./duty.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export const DEFAULT_OVERTIME_MINUTES = 120;
/** A stretch with nothing new for this long (or the overtime limit, if longer) is closed; the next overtime in that
 * chat starts a new one. */
export const STRETCH_GAP_MINUTES = 60;

export const OVERTIME_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_overtime (
  id text PRIMARY KEY,
  bot_id text NOT NULL,
  thread_id text NOT NULL,
  reason text NOT NULL,
  started_at timestamptz NOT NULL,
  last_at timestamptz NOT NULL,
  asked_at timestamptz
)`;
export const OVERTIME_INDEX_SQL = `CREATE INDEX IF NOT EXISTS sticks_overtime_bot ON sticks_overtime (bot_id, last_at DESC)`;
export const OVERTIME_LIMIT_SQL = `ALTER TABLE sticks_company_hours ADD COLUMN IF NOT EXISTS overtime_minutes integer`;

export const REASON_CLOSING = "finishing work when the working day ended";
export const REASON_ASKED = "a job given after hours";

export const ASK_FOR_OVERTIME = (minutes: number) =>
  `You have reached the overtime limit (${formatMinutes(minutes)} past your working hours) on this work. Before you ` +
  "go on, ask whoever gave you this work whether to keep going: the owner here in this chat, or your manager with " +
  "message_bot if the work came from them. Say in one or two lines what is done and what is left. Then wait for their " +
  "answer, and do no more on it until they say yes.";

export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h} hour${h === 1 ? "" : "s"}` : "", m ? `${m} minutes` : ""].filter(Boolean).join(" ") || "0 minutes";
}

/** Whether the working day ended (or a break began) at most `minutes` before `now`. Pure; tested. */
export function endedWithin(hours: Hours, now: Date, minutes: number): boolean {
  if (withinHours(hours, now)) return false;
  for (let back = 1; back <= minutes; back += back < 5 ? 1 : 5) {
    if (withinHours(hours, new Date(now.getTime() - back * 60_000))) return true;
  }
  return withinHours(hours, new Date(now.getTime() - minutes * 60_000));
}

export type OvertimeChoice = "work" | "ask" | "rest";

/** The choice, from the facts. Pure; tested. */
export function overtimeChoice(f: { closingWithin: boolean; personAskedWithin: boolean; openStretch: boolean; asked: boolean }): {
  choice: OvertimeChoice;
  reason?: string;
} {
  if (f.closingWithin) return { choice: "work", reason: REASON_CLOSING };
  if (f.personAskedWithin) return { choice: "work", reason: REASON_ASKED };
  if (f.openStretch && !f.asked) return { choice: "ask" };
  return { choice: "rest" };
}

export class OvertimeStore {
  constructor(private readonly query: SqlQuery) {}
  async ensure(): Promise<void> {
    await this.query(OVERTIME_TABLE_SQL, []);
    await this.query(OVERTIME_INDEX_SQL, []);
    await this.query(COMPANY_HOURS_TABLE_SQL, []);
    await this.query(OVERTIME_LIMIT_SQL, []);
  }
  /** The business's overtime limit in minutes, else the default. */
  async limitFor(botId: string): Promise<number> {
    const rows = (await this.query(
      `SELECT c.overtime_minutes AS m FROM bots b JOIN spaces s ON s.id = b."spaceId"
         JOIN sticks_company_hours c ON c.org_id = s."organizationId" WHERE b.id = $1`,
      [botId],
    ).catch(() => [])) as Array<{ m: number | null }>;
    const m = rows[0]?.m;
    return typeof m === "number" && m >= 0 ? m : DEFAULT_OVERTIME_MINUTES;
  }
  /** Whether someone gave the Stick work in this chat since then: a person in the app or on a messaging app, or another
   * Stick (its manager). The Stick's own follow-ups (keep-going), routines and wake-ups do not count. */
  /** The organization's limit (null when it keeps the default). */
  async limitForOrg(orgId: string): Promise<number> {
    const rows = (await this.query(`SELECT overtime_minutes AS m FROM sticks_company_hours WHERE org_id = $1`, [orgId])) as Array<{ m: number | null }>;
    const m = rows[0]?.m;
    return typeof m === "number" && m >= 0 ? m : DEFAULT_OVERTIME_MINUTES;
  }
  /** Sets the business's limit (null: back to the default); false when the business has no hours to hang it on. */
  async setLimit(orgId: string, minutes: number | null): Promise<boolean> {
    const rows = (await this.query(`UPDATE sticks_company_hours SET overtime_minutes = $2, updated_at = now() WHERE org_id = $1 RETURNING org_id`, [orgId, minutes])) as unknown[];
    return rows.length > 0;
  }
  async personAskedSince(threadId: string, since: Date): Promise<boolean> {
    const rows = (await this.query(
      `SELECT 1 FROM runs WHERE "threadId" = $1 AND trigger IN ('user', 'messaging', 'bot_message') AND "createdAt" >= $2 LIMIT 1`,
      [threadId, since],
    )) as unknown[];
    return rows.length > 0;
  }
  async openStretch(botId: string, threadId: string, now: Date, limit: number): Promise<{ id: string; asked: boolean } | undefined> {
    const rows = (await this.query(
      `SELECT id, asked_at FROM sticks_overtime WHERE bot_id = $1 AND thread_id = $2 AND last_at >= $3 ORDER BY last_at DESC LIMIT 1`,
      [botId, threadId, new Date(now.getTime() - Math.max(STRETCH_GAP_MINUTES, limit) * 60_000)],
    )) as Array<{ id: string; asked_at: unknown }>;
    return rows[0] ? { id: rows[0].id, asked: rows[0].asked_at != null } : undefined;
  }
  /** Writes the overtime down: carries an open stretch on, or starts a new one. */
  async record(botId: string, threadId: string, reason: string, now: Date, open: { id: string } | undefined): Promise<void> {
    if (open) {
      await this.query(`UPDATE sticks_overtime SET last_at = $2, asked_at = NULL WHERE id = $1`, [open.id, now]);
      return;
    }
    await this.query(
      `INSERT INTO sticks_overtime (id, bot_id, thread_id, reason, started_at, last_at) VALUES ($1, $2, $3, $4, $5, $5)`,
      [randomUUID(), botId, threadId, reason, now],
    );
  }
  async markAsked(id: string, now: Date): Promise<void> {
    await this.query(`UPDATE sticks_overtime SET asked_at = $2, last_at = $2 WHERE id = $1`, [id, now]);
  }
  /** The latest stretches, for one Stick or every Stick of an organization. */
  async list(by: { botId: string } | { org: string }, limit = 50): Promise<OvertimeEntry[]> {
    const rows = (await this.query(
      "botId" in by
        ? `SELECT o.bot_id, o.thread_id, o.reason, o.started_at, o.last_at, o.asked_at FROM sticks_overtime o WHERE o.bot_id = $1 ORDER BY o.last_at DESC LIMIT $2`
        : `SELECT o.bot_id, o.thread_id, o.reason, o.started_at, o.last_at, o.asked_at FROM sticks_overtime o
             JOIN bots b ON b.id = o.bot_id JOIN spaces s ON s.id = b."spaceId" WHERE s."organizationId" = $1 ORDER BY o.last_at DESC LIMIT $2`,
      ["botId" in by ? by.botId : by.org, Math.max(1, Math.min(200, Math.floor(limit) || 50))],
    )) as Array<{ bot_id: string; thread_id: string; reason: string; started_at: Date | string; last_at: Date | string; asked_at: Date | string | null }>;
    return rows.map((r) => {
      const from = new Date(r.started_at);
      const to = new Date(r.last_at);
      return {
        stick: r.bot_id,
        thread: r.thread_id,
        reason: r.reason,
        from: from.toISOString(),
        to: to.toISOString(),
        minutes: Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000)),
        asked_to_go_on: r.asked_at != null,
      };
    });
  }
}

export type OvertimeEntry = { stick: string; thread: string; reason: string; from: string; to: string; minutes: number; asked_to_go_on: boolean };

/**
 * Asked by keep-going after a run while the Stick is outside its hours. "work": carry on (and it is written down);
 * "ask": queue the ask-to-go-on prompt once; "rest": stop until the next working hours.
 */
export async function overtimeAfterRun(
  duty: DutyStore,
  store: OvertimeStore,
  e: { botId: string; threadId: string },
  now: Date,
): Promise<{ choice: OvertimeChoice; limit: number }> {
  const d = await duty.get(e.botId);
  const limit = await store.limitFor(e.botId);
  if (!d.hours || dutyState(d, now).state !== "resting") return { choice: "rest", limit };
  const open = await store.openStretch(e.botId, e.threadId, now, limit);
  const { choice, reason } = overtimeChoice({
    closingWithin: endedWithin(d.hours, now, limit),
    personAskedWithin: await store.personAskedSince(e.threadId, new Date(now.getTime() - limit * 60_000)),
    openStretch: open !== undefined,
    asked: open?.asked ?? false,
  });
  if (choice === "work") await store.record(e.botId, e.threadId, reason!, now, open);
  if (choice === "ask" && open) await store.markAsked(open.id, now);
  return { choice, limit };
}
