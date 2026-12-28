// The morning brief at the weekend. It comes every day (lead-stick.ts, Ray 2026-12-27: "Yes, weekends too"), and on Friday
// the owner is asked whether they need it that weekend ("Maybe ask if I need morning brief this weekend. If I don't answer
// you give me anyway. Could ask friday").
//
// - The question is one card in the lead Stick's chat, right after the Friday report, so it comes with something the owner
//   gets anyway. Without a report that day it comes after Friday's own brief. No model turn.
// - No answer: the brief comes, and the card closes itself when Saturday's is due. A no is for that Saturday and Sunday only.
// - A no in the chat counts as well, in any words and on any day: the Stick is told of the open question at the start of a
//   run (sticksRunNotes, patch 0075) and writes the answer down with set_duty (weekend_brief, patch 0139).
// - Not asked: about a brief that wouldn't come at the weekend anyway, because its owner paused it or picked other days.
// - Working hours don't stop the brief, or a Stick that rests at the weekend would never give it. They stop everything else
//   as before: on a day off the brief is told to start nothing. A Stick that its owner sent off duty gives no brief either.
// - A brief for shareholders is an email to people outside. It stays on weekdays.
import { nextCronDateAcross } from "../../../packages/core/src/routines/schedule.ts";
import { clockOf, dayIn } from "./day-limit.js";
import { COMPANY_HOURS_TABLE_SQL, DAYS, type Hours } from "./duty.js";
import { GIVEN_ROUTINES_TABLE_SQL } from "./given-routines-tables.js";
import { BRIEF_NAME, SHAREHOLDER_BRIEF_START } from "./lead-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { FRIDAY_REPORT } from "./rhythm.js";
import type { Lead, PostedAsk } from "./tender-asks.js";
import { WEEKEND_BRIEF_TABLE_SQL } from "./weekend-brief-tables.js";

export const SEND_IT = { id: "weekend_send", label: "Yes, send it" } as const;
export const NOT_THIS_WEEKEND = { id: "weekend_skip", label: "Not this weekend" } as const;
/** What set_duty takes: the whole weekend, or one of its days. */
export const WEEKEND_CHOICES = ["send", "skip", "skip_saturday", "skip_sunday"] as const;
export type WeekendChoice = (typeof WEEKEND_CHOICES)[number];

/** The card run's prompt. A model reads it only when the owner types an answer instead of pressing a button. */
export const WEEKEND_TASK =
  "You asked your owner whether they want the morning brief this weekend. If they said no in any words, call set_duty with " +
  'weekend_brief "skip" ("skip_saturday" or "skip_sunday" for one day), and if they said yes, with "send". Then say in one ' +
  "short line what will happen. It is for this weekend only: do not pause or change the routine. If they wrote about something " +
  "else, do what they ask: without an answer the brief comes.";

const DAY_OFF_NOTE =
  "[Note from Sticks] Today is not a working day in this business. This brief only tells your owner how things stand: start no " +
  "other work, give no teammate a ticket and message none of them. Keep that for the next working day.";

type Day = { date: string; dow: number };
/** The date and the day of the week (0 is Sunday) in a zone. */
export function localDay(tz: string, at: Date): Day {
  const date = dayIn(tz, at).today;
  return { date, dow: new Date(`${date}T00:00:00Z`).getUTCDay() };
}
const plusDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** The Saturday of the weekend that is on, else of the next one. Pure; tested. */
export const weekendOf = (d: Day): string => plusDays(d.date, d.dow === 0 ? -1 : 6 - d.dow);

type Brief = { id: string; botId: string; spaceId: string; userId: string; crons: string[]; timezone: string; active: boolean; prompt: string };
type Row = { bot_id: string; weekend: string; no_saturday: boolean; no_sunday: boolean; answered: boolean; run_id: string | null; message_id: string | null; until: Date | string | null };
type Weekend = { saturday: "comes" | "skipped"; sunday: "comes" | "skipped" };

export type WeekendBriefDeps = {
  query: SqlQuery;
  postAsk: (stick: Lead, text: string, detail: string, actions: Array<{ id: string; label: string }>, task: string) => Promise<PostedAsk | undefined>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
  /** Whether this person runs the Stick's business. */
  owns: (stick: Lead, userId: string) => Promise<boolean>;
  /** Whether this Stick reports to the senior chief of staff instead, so there is no brief of its own to ask about. */
  reports: (stick: string) => Promise<boolean>;
};

/** The words of the card: which days it comes and when. Pure; tested. */
export function weekendWords(crons: string[], timezone: string, now: Date): { text: string; detail: string; until: Date } | undefined {
  const first = nextCronDateAcross(crons, now, timezone);
  if (!first) return undefined;
  const saturday = weekendOf(localDay(timezone, now));
  const names = new Map([[saturday, "Saturday"], [plusDays(saturday, 1), "Sunday"]]);
  const days = [...new Set([first, nextCronDateAcross(crons, first, timezone)].flatMap((at) => (at && names.get(localDay(timezone, at).date)) || []))];
  if (!names.has(localDay(timezone, first).date)) return undefined;
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(first);
  return {
    text: "Do you want the morning brief this weekend?",
    detail: `It comes on ${days.join(" and ")} at ${time}. If you don't answer, I send it.`,
    until: first,
  };
}

export class WeekendBrief {
  constructor(private readonly d: WeekendBriefDeps) {}

  async ensure(): Promise<void> {
    for (const ddl of [WEEKEND_BRIEF_TABLE_SQL, GIVEN_ROUTINES_TABLE_SQL, COMPANY_HOURS_TABLE_SQL]) await ensureTable(this.d.query, ddl);
  }

  /** The morning brief: the one the engine gave, whatever it is called today, or one an owner asked for again by that name. */
  private async briefs(where: string, value: string): Promise<Brief[]> {
    await this.ensure();
    return (await this.d.query(
      `SELECT r.id, r."botId", r."spaceId", b."userId", r.crons, r.timezone, r.active, r.prompt FROM routines r JOIN bots b ON b.id = r."botId"
        WHERE ${where} AND b."archivedAt" IS NULL
          AND (r.name = $2 OR EXISTS (SELECT 1 FROM sticks_given_routines g WHERE g.routine_id = r.id AND g.name = $2))
        ORDER BY r.active DESC, r."createdAt" DESC LIMIT 1`,
      [value, BRIEF_NAME],
    )) as Brief[];
  }
  private readonly briefById = async (routineId: string) => (await this.briefs("r.id = $1", routineId))[0];
  private readonly briefOf = async (botId: string) => (await this.briefs(`r."botId" = $1`, botId))[0];

  private async row(botId: string, weekend: string): Promise<Row | undefined> {
    return ((await this.d.query(`SELECT * FROM sticks_weekend_brief WHERE bot_id = $1 AND weekend = $2`, [botId, weekend])) as Row[])[0];
  }

  // ---- whether it runs ------------------------------------------------------------------------------------------

  /** For the working hours' gate: outside them a Stick still gives its morning brief. */
  readonly isBrief = async (routineId: string): Promise<boolean> => (await this.briefById(routineId)) !== undefined;

  /** For upstream's routineGates (patch 0006): false for a brief the owner doesn't want this weekend. */
  readonly gate = async (routine: { id: string }, at: Date): Promise<boolean> => {
    const brief = await this.briefById(routine.id);
    if (!brief) return true;
    const day = localDay(brief.timezone, at);
    if (day.dow !== 0 && day.dow !== 6) return true;
    if (brief.prompt.startsWith(SHAREHOLDER_BRIEF_START)) return false;
    const row = await this.row(brief.botId, weekendOf(day));
    return !(day.dow === 6 ? row?.no_saturday : row?.no_sunday);
  };

  // ---- the question ---------------------------------------------------------------------------------------------

  /** For runFinishedHooks: the Friday report is out, or, without one today, Friday's brief. Answers whether it asked. */
  async afterRun(e: { runId: string; outcome: string }, now: Date = new Date()): Promise<boolean> {
    if (e.outcome !== "completed") return false;
    await this.ensure();
    const [ran] = (await this.d.query(
      `SELECT r."botId" AS bot, r."routineId" AS routine, EXISTS (SELECT 1 FROM sticks_given_routines g WHERE g.routine_id = r."routineId" AND g.name = $2) AS report
         FROM runs r WHERE r.id = $1 AND r.trigger = 'routine' AND r."routineId" IS NOT NULL`,
      [e.runId, FRIDAY_REPORT],
    )) as Array<{ bot: string; routine: string; report: boolean }>;
    if (!ran) return false;
    const brief = await this.briefOf(ran.bot);
    if (!brief?.active || brief.prompt.startsWith(SHAREHOLDER_BRIEF_START)) return false;
    const today = localDay(brief.timezone, now);
    if (today.dow !== 5) return false;
    if (!ran.report) {
      if (ran.routine !== brief.id) return false;
      const [report] = (await this.d.query(
        `SELECT r."nextRunAt" AS next FROM sticks_given_routines g JOIN routines r ON r.id = g.routine_id WHERE g.bot_id = $1 AND g.name = $2 AND r.active`,
        [ran.bot, FRIDAY_REPORT],
      )) as Array<{ next: Date | string | null }>;
      if (report?.next && localDay(brief.timezone, new Date(report.next)).date === today.date) return false;
    }
    const words = weekendWords(brief.crons, brief.timezone, now);
    if (!words || (await this.d.reports(ran.bot))) return false;
    const weekend = weekendOf(today);
    // The row is the claim: once for a weekend, and never after the owner already said what they want.
    const won = (await this.d.query(`INSERT INTO sticks_weekend_brief (bot_id, weekend, until) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1`, [ran.bot, weekend, words.until])) as unknown[];
    if (!won.length) return false;
    const card = await this.d
      .postAsk({ id: ran.bot, spaceId: brief.spaceId, userId: brief.userId }, words.text, words.detail, [{ ...SEND_IT }, { ...NOT_THIS_WEEKEND }], WEEKEND_TASK)
      .catch(() => undefined);
    if (!card) {
      await this.d.query(`DELETE FROM sticks_weekend_brief WHERE bot_id = $1 AND weekend = $2 AND NOT answered`, [ran.bot, weekend]);
      return false;
    }
    await this.d.query(`UPDATE sticks_weekend_brief SET run_id = $3, message_id = $4 WHERE bot_id = $1 AND weekend = $2`, [ran.bot, weekend, card.runId, card.messageId]);
    return true;
  }

  /** Takes the card's button (an askAnswerHooks hook). False for any other card. */
  async answer(input: { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string }): Promise<boolean> {
    await this.ensure();
    const [row] = (await this.d.query(`SELECT * FROM sticks_weekend_brief WHERE run_id = $1 AND message_id = $2`, [input.runId, input.messageId])) as Row[];
    if (!row) return false;
    const pick = input.answer.trim();
    // Words typed on the card go to the Stick, as a message in the chat does (WEEKEND_TASK).
    if (pick !== SEND_IT.id && pick !== NOT_THIS_WEEKEND.id) return false;
    const [bot] = (await this.d.query(`SELECT id, "spaceId", "userId" FROM bots WHERE id = $1`, [row.bot_id])) as Lead[];
    if (!bot || bot.spaceId !== input.spaceId || !(await this.d.owns(bot, input.answeredByUserId))) return true;
    await this.save(row.bot_id, row.weekend, pick === SEND_IT.id ? "send" : "skip");
    return true;
  }

  /** What the owner said in the chat (set_duty weekend_brief): for the weekend that is on, else the next one. */
  async say(botId: string, choice: WeekendChoice, now: Date = new Date()): Promise<{ weekend: string } & Weekend | { error: string }> {
    const brief = await this.briefOf(botId);
    if (!brief?.active) return { error: "You give no morning brief, so there is nothing to change for the weekend." };
    const weekend = weekendOf(localDay(brief.timezone, now));
    return { weekend, ...(await this.save(botId, weekend, choice)) };
  }

  private async save(botId: string, weekend: string, choice: WeekendChoice): Promise<Weekend> {
    const all = choice === "send" || choice === "skip";
    const no = choice !== "send";
    const [row] = (await this.d.query(
      `INSERT INTO sticks_weekend_brief (bot_id, weekend, no_saturday, no_sunday, answered) VALUES ($1, $2, $3::boolean, $4::boolean, true)
       ON CONFLICT (bot_id, weekend) DO UPDATE SET answered = true,
         no_saturday = CASE WHEN $5::boolean THEN EXCLUDED.no_saturday ELSE sticks_weekend_brief.no_saturday OR EXCLUDED.no_saturday END,
         no_sunday = CASE WHEN $5::boolean THEN EXCLUDED.no_sunday ELSE sticks_weekend_brief.no_sunday OR EXCLUDED.no_sunday END
       RETURNING *`,
      [botId, weekend, no && choice !== "skip_sunday", no && choice !== "skip_saturday", all],
    )) as Row[];
    const said = row!.no_saturday && row!.no_sunday ? NOT_THIS_WEEKEND.id : row!.no_saturday ? "Only on Sunday" : row!.no_sunday ? "Only on Saturday" : SEND_IT.id;
    await this.close(row!, said);
    return { saturday: row!.no_saturday ? "skipped" : "comes", sunday: row!.no_sunday ? "skipped" : "comes" };
  }

  private async close(row: Row, answer: string): Promise<void> {
    if (!row.run_id || !row.message_id) return;
    await this.d.closeAsk({ runId: row.run_id, messageId: row.message_id, answer });
    await this.d.query(`UPDATE sticks_weekend_brief SET run_id = NULL, message_id = NULL WHERE bot_id = $1 AND weekend = $2`, [row.bot_id, row.weekend]);
  }

  /** One look: a card closes when the first brief of its weekend is due, or when there is no brief any more. */
  async pass(now: Date = new Date()): Promise<void> {
    await this.ensure();
    for (const row of (await this.d.query(`SELECT * FROM sticks_weekend_brief WHERE run_id IS NOT NULL`, [])) as Row[]) {
      if (row.until && new Date(row.until) > now && (await this.briefOf(row.bot_id))?.active) continue;
      await this.close(row, "Not answered");
    }
    await this.d.query(`DELETE FROM sticks_weekend_brief WHERE run_id IS NULL AND created_at < $1`, [new Date(now.getTime() - 30 * 86_400_000)]);
  }

  // ---- what the Stick is told at the start of a run -------------------------------------------------------------

  readonly note = async (r: { runId: string; botId: string; trigger: string }, now: Date = new Date()): Promise<string | undefined> => {
    if (r.trigger === "routine") return this.dayOffNote(r, now);
    if (r.trigger !== "user" && r.trigger !== "messaging") return undefined;
    await this.ensure();
    // Cheap for every other Stick: only one that was asked about a weekend lately has a row.
    const [last] = (await this.d.query(`SELECT * FROM sticks_weekend_brief WHERE bot_id = $1 ORDER BY weekend DESC LIMIT 1`, [r.botId])) as Row[];
    const brief = last && (await this.briefOf(r.botId));
    if (!last || !brief?.active || localDay(brief.timezone, now).date > plusDays(last.weekend, 1)) return undefined;
    const stands = last.no_saturday && last.no_sunday ? "your owner said no, so it is skipped" : last.no_saturday || last.no_sunday ? `your owner wants only ${last.no_saturday ? "Sunday" : "Saturday"}'s` : last.answered ? "your owner said yes, so it comes" : "you asked your owner on Friday whether they want it, and without an answer it comes";
    return (
      `[Note from Sticks] The morning brief on Saturday ${last.weekend} and the Sunday after: ${stands}. ` +
      'When their message says, in any words, that they don\'t want it or do want it after all, call set_duty with weekend_brief ("skip", "send", ' +
      '"skip_saturday" or "skip_sunday") and say in one short line what will happen. It is for this weekend only: do not pause or change the ' +
      "routine for it. If their message is about something else, do not bring this up."
    );
  };

  private async dayOffNote(r: { runId: string; botId: string }, now: Date): Promise<string | undefined> {
    const [run] = (await this.d.query(`SELECT "routineId" AS routine FROM runs WHERE id = $1`, [r.runId])) as Array<{ routine: string | null }>;
    if (!run?.routine || !(await this.briefById(run.routine))) return undefined;
    const [c] = (await this.d.query(
      `SELECT c.hours FROM bots b JOIN spaces s ON s.id = b."spaceId" JOIN sticks_company_hours c ON c.org_id = s."organizationId" WHERE b.id = $1`,
      [r.botId],
    )) as Array<{ hours: Hours | null }>;
    const day = DAYS[localDay(await clockOf(this.d.query, r.botId), now).dow]!;
    return c?.hours && !c.hours.days[day]?.length ? DAY_OFF_NOTE : undefined;
  }
}
