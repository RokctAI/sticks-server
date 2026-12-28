// Working hours and "off duty" for a Stick (Ray 11-09: "working hours", "off duty when told not to work",
// resting states). Each Stick may have weekly working hours in a time zone, and may be told to go off duty, either
// until a time or until told to come back. Off duty or outside its hours, a Stick's routines skip their occurrence
// (upstream routine gate, patch 0006) and keep-going does not push it on. A person writing to the Stick still gets
// an answer: the owner talking to it is never blocked, only work the Stick would start by itself.
// The owner tells the Stick in chat; the Stick calls the built-in "duty" plugin; the app reads the state to show
// the Stick resting.
//
// Company hours (Ray 2026-12-20: "Other sticks have to get working hours from company working hours"). A business keeps
// its working hours once, per organization (sticks_company_hours). A Stick with no hours of its own follows them, so
// the owner sets the hours in one place. The chief of staff asks for them once after onboarding; a business that
// finishes onboarding without them gets Monday to Friday 08:00 to 17:00 in its time zone. Who does not follow them:
//   - the chief of staff, whose morning brief and Monday review run before the working day (lead-stick.ts,
//     weekly-review.ts) and who answers the owner at any hour;
//   - the platform's own Sticks (spawn keys "sticks-...", "lesson-host:...": onboarding, hub lead, senior chief of
//     staff, reliability engineer, market watch, owner's PA, boards) and every Stick in the hub team's space, which
//     stay on duty around the clock (Ray 2026-12-20: the hub team and the senior chief of staff are always on);
//   - a Stick that came set up with its own hours or set to always on (Ray 2026-12-20: "some sticks come set like in
//     cortex"): its own setting always wins, and nothing here writes over it.
// A business with no company hours is unchanged: its Sticks stay always on until hours are set.
import { DEFAULT_TIME_ZONE, readLocale } from "./company-locale.js";
import { hiringKind } from "./hiring.js";
import { HUB_TEAM_SPACE_TABLE_SQL } from "./hub-team.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

export const DUTY_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_duty (
  bot_id text PRIMARY KEY,
  hours jsonb,
  off_until timestamptz,
  off_reason text,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;
/** A Stick told to work around the clock, whatever its company's hours (a preset Stick, or the owner's word). */
export const DUTY_ALWAYS_ON_SQL = `ALTER TABLE sticks_duty ADD COLUMN IF NOT EXISTS always_on boolean NOT NULL DEFAULT false`;

/** One row per organization (a business). source: "owner" when the owner gave them, "default" when they were filled in. */
export const COMPANY_HOURS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_company_hours (
  org_id text PRIMARY KEY,
  hours jsonb NOT NULL,
  source text NOT NULL DEFAULT 'owner',
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Day = (typeof DAYS)[number];
/** Weekly hours: per day a list of [start, end) in "HH:MM" local time; a day not listed is a rest day. */
export type Hours = { tz: string; days: Partial<Record<Day, Array<[string, string]>>> };
/** Where a Stick's hours come from: its own, its company's, always on by its own setting, or none set (always on). */
export type HoursSource = "own" | "company" | "always" | "none";
export type Duty = { hours: Hours | null; offUntil: Date | null; offReason: string | null; source: HoursSource };
export type DutyState = { on_duty: boolean; state: "working" | "off_duty" | "resting"; reason: string | null; until: string | null };

export class DutyError extends Error {}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;

/** Checks and normalises hours sent by the app or the Stick. Throws DutyError on anything malformed. */
export function parseHours(input: unknown): Hours {
  const h = input as { tz?: unknown; days?: unknown };
  if (!h || typeof h.tz !== "string" || !h.tz) throw new DutyError("hours.tz must be a time zone such as Africa/Johannesburg");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: h.tz });
  } catch {
    throw new DutyError("hours.tz is not a known time zone");
  }
  if (!h.days || typeof h.days !== "object") throw new DutyError("hours.days must map days to time ranges");
  const days: Hours["days"] = {};
  for (const [day, ranges] of Object.entries(h.days as Record<string, unknown>)) {
    if (!(DAYS as readonly string[]).includes(day)) throw new DutyError(`unknown day ${day}`);
    if (!Array.isArray(ranges)) throw new DutyError(`hours for ${day} must be a list of [start, end]`);
    days[day as Day] = ranges.map((r) => {
      if (!Array.isArray(r) || r.length !== 2 || !HHMM.test(String(r[0])) || !HHMM.test(String(r[1])) || String(r[0]) >= String(r[1]))
        throw new DutyError(`each range for ${day} must be ["HH:MM","HH:MM"] with start before end`);
      return [String(r[0]), String(r[1])] as [string, string];
    });
  }
  return { tz: h.tz, days };
}

/** The day and "HH:MM" of `at` in a time zone. */
function localDayTime(at: Date, tz: string): { day: Day; hhmm: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return { day: String(parts.weekday).toLowerCase().slice(0, 3) as Day, hhmm: `${parts.hour}:${parts.minute}` };
}

export function withinHours(hours: Hours, at: Date): boolean {
  const { day, hhmm } = localDayTime(at, hours.tz);
  return (hours.days[day] ?? []).some(([start, end]) => hhmm >= start && hhmm < end);
}

/** Pure; tested. Off duty wins over hours; no hours set means always working. */
export function dutyState(duty: Duty, at: Date): DutyState {
  if (duty.offUntil && duty.offUntil.getTime() > at.getTime()) {
    const forever = !Number.isFinite(duty.offUntil.getTime()) || duty.offUntil.getUTCFullYear() >= 9999;
    return { on_duty: false, state: "off_duty", reason: duty.offReason, until: forever ? null : duty.offUntil.toISOString() };
  }
  if (duty.hours && !withinHours(duty.hours, at)) return { on_duty: false, state: "resting", reason: "outside working hours", until: null };
  return { on_duty: true, state: "working", reason: null, until: null };
}

/** The default working week (Ray 2026-12-20): Monday to Friday, 08:00 to 17:00, in the business's time zone. */
export function defaultCompanyHours(tz: string): Hours {
  const day: Array<[string, string]> = [["08:00", "17:00"]];
  return parseHours({ tz, days: { mon: day, tue: day, wed: day, thu: day, fri: day } });
}

/** Whether a Stick with no hours of its own takes its company's hours. Pure; tested. See the note at the top. */
export function followsCompany(stick: { spawnKey: string | null; description: string | null; inHubTeam: boolean }): boolean {
  if (stick.inHubTeam) return false;
  const key = stick.spawnKey ?? "";
  if (key.startsWith("sticks-") || key.startsWith("lesson-host:")) return false;
  return hiringKind(stick) !== "chief";
}

/** A Stick's hours from its own setting, else its company's when it follows them. Pure; tested. */
export function resolveHours(
  own: { hours: Hours | null; alwaysOn: boolean },
  follows: boolean,
  company: Hours | null,
): { hours: Hours | null; source: HoursSource } {
  if (own.hours) return { hours: own.hours, source: "own" };
  if (own.alwaysOn) return { hours: null, source: "always" };
  if (follows && company) return { hours: company, source: "company" };
  return { hours: null, source: "none" };
}

/** "Until told otherwise" is stored as this date. */
export const UNTIL_TOLD = new Date("9999-12-31T00:00:00Z");

type DutyRow = {
  hours: Hours | null;
  off_until: Date | string | null;
  off_reason: string | null;
  always_on: boolean | null;
  spawn_key: string | null;
  description: string | null;
  hub_team: boolean | null;
  company_hours: Hours | null;
};

export class DutyStore {
  constructor(private readonly query: SqlQuery) {}
  /** Its tables, made once for everybody who asks: Postgres fails one of two that make the same table at once. */
  async ensure(): Promise<void> {
    for (const sql of [DUTY_TABLE_SQL, DUTY_ALWAYS_ON_SQL, COMPANY_HOURS_TABLE_SQL, HUB_TEAM_SPACE_TABLE_SQL]) await ensureTable(this.query, sql);
  }
  /** The Stick's duty as it applies now: its own hours, else its company's when it follows them (see the top). */
  async get(botId: string): Promise<Duty> {
    const rows = (await this.query(
      `SELECT d.hours, d.off_until, d.off_reason, d.always_on, b."spawnKey" AS spawn_key, b.description,
              (ht.space_id IS NOT NULL) AS hub_team, c.hours AS company_hours
         FROM bots b
         JOIN spaces s ON s.id = b."spaceId"
         LEFT JOIN sticks_duty d ON d.bot_id = b.id
         LEFT JOIN sticks_company_hours c ON c.org_id = s."organizationId"
         LEFT JOIN sticks_hub_team_space ht ON ht.space_id = b."spaceId"
        WHERE b.id = $1`,
      [botId],
    )) as DutyRow[];
    const r = rows[0];
    if (!r) return { hours: null, offUntil: null, offReason: null, source: "none" };
    const follows = followsCompany({ spawnKey: r.spawn_key, description: r.description, inHubTeam: r.hub_team === true });
    const { hours, source } = resolveHours({ hours: r.hours, alwaysOn: r.always_on === true }, follows, r.company_hours);
    return { hours, offUntil: r.off_until ? new Date(r.off_until) : null, offReason: r.off_reason, source };
  }
  /** Own hours; null drops them, so the Stick follows its company's hours again. Clears always on. */
  async setHours(botId: string, hours: Hours | null): Promise<void> {
    await this.query(
      `INSERT INTO sticks_duty (bot_id, hours, always_on) VALUES ($1, $2::jsonb, false)
       ON CONFLICT (bot_id) DO UPDATE SET hours = EXCLUDED.hours, always_on = false, updated_at = now()`,
      [botId, hours ? JSON.stringify(hours) : null],
    );
  }
  /** Always on duty whatever the company's hours; drops any own hours. */
  async setAlwaysOn(botId: string): Promise<void> {
    await this.query(
      `INSERT INTO sticks_duty (bot_id, hours, always_on) VALUES ($1, NULL, true)
       ON CONFLICT (bot_id) DO UPDATE SET hours = NULL, always_on = true, updated_at = now()`,
      [botId],
    );
  }
  async setOff(botId: string, until: Date | null, reason: string | null): Promise<void> {
    await this.query(
      `INSERT INTO sticks_duty (bot_id, off_until, off_reason) VALUES ($1, $2, $3)
       ON CONFLICT (bot_id) DO UPDATE SET off_until = EXCLUDED.off_until, off_reason = EXCLUDED.off_reason, updated_at = now()`,
      [botId, until, reason],
    );
  }
  /** The organization's hours, or null when the business has none. */
  async companyHours(orgId: string): Promise<{ hours: Hours; source: "owner" | "default" } | null> {
    const rows = (await this.query(`SELECT hours, source FROM sticks_company_hours WHERE org_id = $1`, [orgId])) as Array<{ hours: Hours; source: string }>;
    const r = rows[0];
    return r ? { hours: r.hours, source: r.source === "default" ? "default" : "owner" } : null;
  }
  /** Sets (or with null, removes) the organization's hours. */
  async setCompanyHours(orgId: string, hours: Hours | null, source: "owner" | "default" = "owner"): Promise<void> {
    if (!hours) {
      await this.query(`DELETE FROM sticks_company_hours WHERE org_id = $1`, [orgId]);
      return;
    }
    await this.query(
      `INSERT INTO sticks_company_hours (org_id, hours, source) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (org_id) DO UPDATE SET hours = EXCLUDED.hours, source = EXCLUDED.source, updated_at = now()`,
      [orgId, JSON.stringify(hours), source],
    );
  }
  /** Fills in the default week once, only when the business has no hours yet; returns whether it did. */
  async defaultCompanyHoursOnce(orgId: string, tz: string): Promise<boolean> {
    const rows = (await this.query(
      `INSERT INTO sticks_company_hours (org_id, hours, source) VALUES ($1, $2::jsonb, 'default') ON CONFLICT (org_id) DO NOTHING RETURNING org_id`,
      [orgId, JSON.stringify(defaultCompanyHours(tz))],
    )) as unknown[];
    return rows.length > 0;
  }
}

/** Applies one change from the app or the plugin: {hours} | {hours:null} (follow the company's hours) |
 * {always_on:true} | {off:{until?, reason?}} | {on:true}. Company hours go through the route (they need its checks). */
export async function applyDutyChange(store: DutyStore, botId: string, body: unknown, now: Date): Promise<DutyState> {
  const b = (body ?? {}) as { hours?: unknown; always_on?: unknown; off?: { until?: unknown; reason?: unknown }; on?: unknown };
  if (b.always_on === true) await store.setAlwaysOn(botId);
  else if ("hours" in b) await store.setHours(botId, b.hours === null ? null : parseHours(b.hours));
  if (b.off !== undefined) {
    let until = UNTIL_TOLD;
    if (b.off.until !== undefined && b.off.until !== null) {
      const d = new Date(String(b.off.until));
      if (!Number.isFinite(d.getTime()) || d.getTime() <= now.getTime()) throw new DutyError("off.until must be a time in the future");
      until = d;
    }
    const reason = typeof b.off.reason === "string" ? b.off.reason.slice(0, 200) : null;
    await store.setOff(botId, until, reason);
  }
  if (b.on === true) await store.setOff(botId, null, null);
  return dutyState(await store.get(botId), now);
}

export function dutyPluginDocument(engineUrl: string): unknown {
  const hoursSchema = {
    type: "object",
    properties: {
      tz: { type: "string", description: "Time zone, such as Africa/Johannesburg" },
      days: { type: "object", description: "mon to sun, each a list of [\"HH:MM\",\"HH:MM\"]; a day left out is a rest day", additionalProperties: { type: "array", items: { type: "array", items: { type: "string" } } } },
    },
  };
  const stick = { stick_id: { type: "string", description: "This Stick's id" }, thread_id: { type: "string", description: "The chat, if the id is not known" } };
  return {
    openapi: "3.0.3",
    info: { title: "Duty", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      "/internal/duty": {
        post: {
          operationId: "set_duty",
          summary:
            "Go off duty when the owner says to stop working (optionally until a time), come back on duty when told, or set weekly working hours. Off duty or outside hours you start no work by yourself; you still answer people. hours:null drops your own hours so you follow the company's working hours; always_on:true keeps you on duty around the clock. The chief of staff alone sets the company's working hours (company_hours), which every Stick without hours of its own follows. Outside your hours, work a person gives you is approved overtime: do it, never refuse it or ask them to wait for working hours. Finish work still under way when your day ends; if you reach the overtime limit you are told, and then you ask before going on. weekend_brief: when your owner says, in any words and on any day, that they don't want your morning brief this weekend, or want it after all; it is for that Saturday and Sunday only, so never pause or change the routine for it. weather_town: when your owner names the town whose weather your morning brief should bring, or another one than now.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ...stick,
                    off: { type: "object", properties: { until: { type: "string", format: "date-time" }, reason: { type: "string" } } },
                    on: { type: "boolean" },
                    always_on: { type: "boolean", description: "On duty around the clock, whatever the company's hours" },
                    hours: { ...hoursSchema, description: "This Stick's own weekly hours; null to follow the company's hours" },
                    weekend_brief: { type: "string", enum: ["send", "skip", "skip_saturday", "skip_sunday"], description: "The morning brief this weekend, or the next one on a weekday: skip both days, one of them, or send it" },
                    weather_town: { type: "string", description: "The town for the weather in the morning brief, with its country when it is another one (Harare, Zimbabwe); empty to use the company address again" },
                    company_hours: { ...hoursSchema, description: "Chief of staff only: the business's working hours for every Stick that has none of its own" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "The Stick's duty state" } },
        },
      },
    },
  };
}

/**
 * A business that finishes onboarding gets the default week (Monday to Friday 08:00 to 17:00) unless it already has
 * hours, in its own time zone: the one Pulsar gave the chief of staff's account (company-locale.ts), else
 * STICKS_TIMEZONE, else South Africa's. The chief of staff then asks the owner once and saves their answer over it.
 * Returns the hours filled in, or undefined when the business already had hours or the Stick is unknown.
 */
export async function fillDefaultCompanyHours(query: SqlQuery, chiefId: string, env: NodeJS.ProcessEnv = process.env): Promise<Hours | undefined> {
  const store = new DutyStore(query);
  await store.ensure();
  const rows = (await query(`SELECT s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [chiefId])) as Array<{ org: string }>;
  const org = rows[0]?.org;
  if (!org) return undefined;
  const locale = await readLocale(query, chiefId).catch(() => undefined);
  const named = [locale?.timeZone, env.STICKS_TIMEZONE?.trim(), DEFAULT_TIME_ZONE.ZA].find((tz): tz is string => {
    if (!tz) return false;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  })!;
  return (await store.defaultCompanyHoursOnce(org, named)) ? defaultCompanyHours(named) : undefined;
}
