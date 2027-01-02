// The company's meeting rhythm grows with its headcount (Ray 2026-12-11: "Do we need to activate all or when we have
// humans? Can't have two people meeting multiple times"). Nothing is set up by hand; plain code switches meetings on
// and off as people join or leave. Headcount is the number of people at the company as Pulsar knows them: enabled
// human users (is_stick not set), the owner included, staff with or without a Stick (core api.sticks.headcount).
//   - Always (Sticks only, or the owner plus one person): no people meetings. Sticks keep their own sittings
//     (boards.ts) and the owner gets the morning brief plus a FRIDAY REPORT (done, numbers, what slipped).
//   - 3 or more people: a MONDAY TEAM MEETING at office start + 1 hour (after the Stick sittings and the weekly
//     review). The chief of staff prepares the agenda; each person's assigned Stick sends a proxy update.
//   - 6 or more people: a 15-minute MORNING HUDDLE on Tuesday to Friday at office start + 15 minutes (today's
//     priorities and blockers). Monday has the team meeting instead.
// Times follow the chief of staff's working hours, else the company's (duty.ts); without either, 08:00 to 17:00. When those
// hours change the meetings move with them, except one whose time somebody picked (given-routines.ts).
// A meeting switched off by headcount comes back when headcount returns. One the owner paused stays paused, and one the
// owner deleted stays deleted, however many people join (given-routines.ts).
// The Monday meeting and the huddle also wait until the business has finished onboarding (onboarding-gate.ts), and
// come back once it has; the Friday report does not wait.
// This adds to the weekly review (Monday 07:00, weekly-review.ts) from the operating rhythm proposal; it does not repeat it.
import { nextCronDateAcross } from "../../../packages/core/src/routines/schedule.ts";
import type { Lead } from "./board-notes.js";
import type { Hours } from "./duty.js";
import { followLead, givenRoutine, giveRoutine, type Zone, zoneFor } from "./given-routines.js";
import { type OnboardingState, WAITS_FOR_ONBOARDING } from "./onboarding-gate.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export type Meeting = { name: string; minPeople: number; cron: (h: OfficeHours) => string; prompt: string };
export type OfficeHours = { startMin: number; fridayEndMin: number };

export const DEFAULT_OFFICE: OfficeHours = { startMin: 8 * 60, fridayEndMin: 17 * 60 };

const at = (min: number, days: string) => `${min % 60} ${Math.floor(min / 60)} * * ${days}`;

const NO_SEND =
  "Never send, pay, sign or delete anything from this meeting: ask first. Keep everyone's words short; nobody should " +
  "read more than a minute.";

/** The name the Friday report is given under. */
export const FRIDAY_REPORT = "Friday report";

export const MEETINGS: Meeting[] = [
  {
    name: FRIDAY_REPORT,
    minPeople: 1,
    cron: (h) => at(Math.max(h.startMin + 60, h.fridayEndMin - 120), "5"),
    prompt: [
      "Friday report for the owner. One short message: what got done this week (one line each, most important first),",
      "the week's numbers from Pulsar only (revenue against last week and the same week last month, cash, money owed",
      "and overdue), what slipped and what you are doing about it, and at most three things the owner should decide",
      "before Monday, each one line with what you propose. If nothing slipped, say so in one line.",
      NO_SEND,
    ].join(" "),
  },
  {
    name: "Monday team meeting",
    minPeople: 3,
    cron: (h) => at(h.startMin + 60, "1"),
    prompt: [
      "Monday team meeting. You run it for the people in the company. Draw up a short agenda from the weekly review,",
      "the boards' latest minutes and last week's open actions: this week's priorities, who owns what, and blockers.",
      "Ask each person's assigned Stick with message_bot for a three-line update for its person (done, this week,",
      "blocked): the Sticks attend by proxy, so people are not pulled into chat. Then send each person, through their",
      "assigned Stick, one message with the agenda, the updates and the actions they own. If a calendar is connected,",
      "offer the owner a 30-minute invite for the people instead, as an ask. Save the actions in your memory under",
      "'Team actions' and check them at the next meeting.",
      NO_SEND,
    ].join(" "),
  },
  {
    name: "Morning huddle",
    minPeople: 6,
    cron: (h) => at(h.startMin + 15, "2-5"),
    prompt: [
      "Morning huddle (15 minutes at most). Ask each person's assigned Stick with message_bot for its person's top",
      "priority today and any blocker, in one line each. Send everyone one combined list through their assigned",
      "Sticks, and take each blocker to whoever can clear it. Do not repeat yesterday's list if nothing changed.",
      NO_SEND,
    ].join(" "),
  },
];

/** Office hours from the chief of staff's working hours, else 08:00 to 17:00. Pure; tested. */
export function officeHours(hours: Hours | null | undefined): OfficeHours {
  const toMin = (hhmm: string) => +hhmm.slice(0, 2) * 60 + +hhmm.slice(3, 5);
  const mon = hours?.days.mon?.[0];
  const fri = hours?.days.fri;
  return {
    startMin: mon ? toMin(mon[0]) : DEFAULT_OFFICE.startMin,
    fridayEndMin: fri?.length ? toMin(fri[fri.length - 1]![1]) : DEFAULT_OFFICE.fridayEndMin,
  };
}

/** Which meetings a company of this size holds. Pure; tested. */
export function meetingsFor(headcount: number): string[] {
  return MEETINGS.filter((m) => headcount >= m.minPeople).map((m) => m.name);
}

export const RHYTHM_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_rhythm_paused (
  routine_id text PRIMARY KEY,
  paused_at timestamptz NOT NULL DEFAULT now()
)`;

/**
 * Brings each space's meetings in line with its headcount: adds the meetings it now needs to the chief of staff,
 * pauses the ones it no longer needs (marking them as paused by headcount), and resumes only those it paused itself.
 */
export async function syncRhythm(
  query: SqlQuery,
  leads: Lead[],
  /** People at the company, from Pulsar; undefined when Pulsar cannot be asked (the space is left as it is). */
  people: (lead: Lead) => Promise<number | undefined>,
  /** Whether the business finished onboarding (onboarding-gate.ts): until it is done, meetings that read the plan wait. */
  onboarding: (lead: Lead) => Promise<OnboardingState>,
  zone: Zone,
  wake: (routineId: string, at: Date) => Promise<unknown>,
  now: Date = new Date(),
): Promise<{ added: number; paused: number; resumed: number }> {
  await query(RHYTHM_TABLE_SQL, []);
  await followLead(query, leads, MEETINGS.map((m) => m.name), wake, now);
  const out = { added: 0, paused: 0, resumed: 0 };
  for (const lead of leads) {
    const count = await people(lead).catch(() => undefined);
    if (count === undefined) continue;
    const ready = await onboarding(lead).catch((): OnboardingState => "unknown");
    if (ready === "unknown") continue;
    const want = new Set(meetingsFor(Math.max(1, count)).filter((name) => ready === "done" || !WAITS_FOR_ONBOARDING.has(name)));
    // The chief of staff's own hours, else the company's (duty.ts), else 08:00 to 17:00.
    const duty = (await query(
      `SELECT COALESCE(d.hours, c.hours) AS hours FROM bots b JOIN spaces s ON s.id = b."spaceId"
         LEFT JOIN sticks_duty d ON d.bot_id = b.id LEFT JOIN sticks_company_hours c ON c.org_id = s."organizationId"
        WHERE b.id = $1`,
      [lead.id],
    ).catch(() => [])) as Array<{ hours: Hours | null }>;
    const office = officeHours(duty[0]?.hours);
    const timezone = await zoneFor(zone, lead.id);
    for (const m of MEETINGS) {
      const cron = m.cron(office);
      const wanted = want.has(m.name);
      if (wanted && (await giveRoutine(query, lead, { name: m.name, prompt: m.prompt, cron, was: [m.cron(DEFAULT_OFFICE)], timezone, notify: true, leads: true }, wake, now)).made) {
        out.added++;
        continue;
      }
      const { id } = await givenRoutine(query, lead, m.name);
      if (!id) continue;
      const [row] = (await query(`SELECT id, active, crons, timezone FROM routines WHERE id = $1`, [id])) as Array<{ id: string; active: boolean; crons: string[]; timezone: string }>;
      if (wanted) {
        if (row && !row.active) {
          const ours = (await query(`DELETE FROM sticks_rhythm_paused WHERE routine_id = $1 RETURNING routine_id`, [row.id])) as unknown[];
          const next = ours.length ? nextCronDateAcross(row.crons, now, row.timezone) : null;
          if (next) {
            await query(`UPDATE routines SET active = true, "nextRunAt" = $2, "updatedAt" = $3 WHERE id = $1`, [row.id, next, now]);
            await wake(row.id, next);
            out.resumed++;
          }
        }
      } else if (row?.active) {
        await query(`UPDATE routines SET active = false, "updatedAt" = $2 WHERE id = $1`, [row.id, now]);
        await query(`INSERT INTO sticks_rhythm_paused (routine_id) VALUES ($1) ON CONFLICT DO NOTHING`, [row.id]);
        out.paused++;
      }
    }
  }
  return out;
}
