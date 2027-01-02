// A Stick offers the recurring work it could take on when an owner connects an app (queue item 298, Ray 2026-12-21).
// Every few minutes plain code asks Pulsar which apps each owner of a business has connected. When one turns connected, the
// Sticks whose role can use it are each asked once to write up to two regular jobs to a memory note (one model turn
// per Stick). Plain code turns the note into one card in that Stick's chat, with each time moved inside the Stick's
// working hours. Nothing is scheduled before the owner's yes: Start makes the routines the owner left ticked, Not now
// drops the offer. What the card shows is what is saved: the job's own words on the card become the routine's prompt.
//
// An app belongs to the person who connected it, so all of this goes by owner (item 827): the look, the card, which only
// that owner sees and answers, and the routine, which opens the apps of whoever pressed Start (startedBy). A Stick made at
// sign-up runs under a stand-in with no apps, so asking about the Stick's own user never found any in such a business.
//
// The first look at an owner only writes down what is already connected, so apps connected long ago raise nothing. A
// space made in the last day is the exception: whatever its owner has connected by the first look counts as new.
// An app is asked about again at most every REASK_DAYS, so a reconnect does not bring the same offer back.
import { createHash, randomUUID } from "node:crypto";

import { nextCronDate } from "../../../packages/core/src/routines/schedule.ts";
import { DAYS, type Day, type Hours } from "./duty.js";
import { OLD_ZONE, reschedule, type Scheduled, SCHEDULED_SQL, type Zone, zoneFor } from "./given-routines.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import { OWNER_PA_SPAWN_PREFIX } from "./owner-pa.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { ROLE_END, ROLE_START } from "./role-training.js";
import { OFFERED_ROUTINES_TABLE_SQL, OWNER_APPS_TABLE_SQL, ROUTINE_OFFERS_TABLE_SQL } from "./routine-offers-tables.js";
import { clearNote, type StickNotes } from "./stick-notes.js";

/** The memory note a Stick writes its offer to, one per app and owner, so two connected together never share a note. */
export const ROUTINE_OFFER_PREFIX = "routine-offer-";
const ownerMark = (userId: string) => createHash("sha256").update(userId).digest("hex").slice(0, 10);
export const offerPath = (app: string, userId: string) => `${ROUTINE_OFFER_PREFIX}${app}-${ownerMark(userId)}.md`;
/** The most jobs one card offers. */
export const MAX_JOBS = 2;
/** The most Sticks asked when one app is connected, so one tap never fills every chat. */
export const MAX_STICKS_PER_APP = 3;
export const REASK_DAYS = 30;
/** How often the engine asks Pulsar which apps are connected. */
export const CONNECTIONS_EVERY_MS = 5 * 60_000;
const NEW_SPACE_MS = 24 * 60 * 60_000;
const MAX_NAME = 60;
const MAX_WHAT = 300;

export type Stick = { id: string; spaceId: string; userId: string };
/** An owner of a business, by the name a Stick calls them. */
export type OfferOwner = { userId: string; name: string };
/** One regular job on a card: `what` is shown to the owner and is what the Stick is told to do. */
export type Job = { name: string; days: Day[]; time: string; what: string };
export type RoutineOffer = { id: string; botId: string; app: string; label: string; jobs: Job[]; at: string };

// ---- which Sticks an app suits ----------------------------------------------------------------

const MAIL = /\b(sales|customers?|clients?|support|care|service|reception\w*|admin\w*|secretar\w*|assistant|pa|account\w*|bookkeep\w*|financ\w*|purchas\w*|procure\w*|hr|human resources|recruit\w*|marketing|operations|office)\b/i;
const BOOKS = /\b(account\w*|bookkeep\w*|financ\w*|audit\w*|payroll|invoic\w*|debtors?|creditors?|purchas\w*|procure\w*)\b/i;
/** The roles each app suits, read from the Stick's role. An app not listed goes to the chief of staff. */
export const SUITS: Readonly<Record<string, RegExp>> = {
  gmail: MAIL,
  m365: MAIL,
  google_calendar: /\b(sales|reception\w*|admin\w*|secretar\w*|assistant|pa|projects?|operations|office|hr|human resources|recruit\w*)\b/i,
  google_drive: /\b(admin\w*|secretar\w*|assistant|pa|documents?|projects?|legal|compliance|marketing|research\w*|office)\b/i,
  quickbooks: BOOKS,
  sage: BOOKS,
  xero: BOOKS,
  slack: /\b(projects?|operations|support|developer|engineer|office)\b/i,
  whatsapp: /\b(sales|customers?|clients?|support|care|service|reception\w*|marketing)\b/i,
};

/** The Stick's role: the first line of its description, plus the roles its training block names. Pure; tested. */
export function roleOf(description: string | null, instructions: string | null): string {
  const first = (description ?? "").trim().split("\n")[0]!.slice(0, 160);
  const text = instructions ?? "";
  const start = text.indexOf(ROLE_START);
  const end = text.indexOf(ROLE_END);
  const block = start >= 0 && end > start ? text.slice(start, end) : "";
  const roles = /^Your roles?: (.+)\.$/m.exec(block)?.[1] ?? "";
  return `${first} ${roles}`.trim();
}

export type Candidate = Stick & { spawnKey: string | null; description: string | null; instructions: string | null; assigned: boolean };

/**
 * The Sticks to ask about one app: those whose role suits it, oldest first, at most MAX_STICKS_PER_APP; when none does,
 * the space's lead. The platform's own Sticks (boards, market watch, lesson hosts, onboarding) are never asked, except
 * this owner's own PA; nor is a Stick assigned to a person, whose regular work comes from that person. Pure; tested.
 */
export function sticksFor(app: string, leadId: string, team: Candidate[], ownerId: string): Candidate[] {
  const open = team.filter((s) => {
    const key = s.spawnKey ?? "";
    if (s.id === leadId) return false;
    if (s.assigned || key.startsWith("lesson-host:")) return false;
    return !key.startsWith("sticks-") || (key.startsWith(OWNER_PA_SPAWN_PREFIX) && s.userId === ownerId);
  });
  const suited = open.filter((s) => SUITS[app]?.test(roleOf(s.description, s.instructions))).slice(0, MAX_STICKS_PER_APP);
  if (suited.length) return suited;
  // While the business is still onboarding its lead is the onboarding Stick: the offer waits for the chief of staff.
  return team.filter((s) => s.id === leadId && !(s.spawnKey ?? "").startsWith(ONBOARDING_SPAWN_KEY));
}

// ---- the note a Stick writes --------------------------------------------------------------------

const WEEKDAYS: Day[] = ["mon", "tue", "wed", "thu", "fri"];
const WEEK: Day[] = [...WEEKDAYS, "sat", "sun"];

/** "weekdays 09:00", "daily 08:30", "mon,thu 14:00" as days and a time; undefined when it is none of these. Pure; tested. */
export function parseWhen(text: string): { days: Day[]; time: string } | undefined {
  const m = /^\s*(.+?)\s+(?:at\s+)?([01]?\d|2[0-3])[:h]([0-5]\d)\s*$/i.exec(text);
  if (!m) return undefined;
  const time = `${m[2]!.padStart(2, "0")}:${m[3]}`;
  const words = m[1]!.toLowerCase().replace(/\bevery\b|\band\b/g, " ").split(/[\s,]+/).filter(Boolean);
  if (words.length === 1 && /^weekdays?$/.test(words[0]!)) return { days: WEEKDAYS, time };
  if (words.length === 1 && /^(daily|day)$/.test(words[0]!)) return { days: WEEK, time };
  const picked = new Set<Day>();
  for (const w of words) {
    const day = WEEK.find((d) => new RegExp(`^${d}[a-z]*$`).test(w));
    if (!day) return undefined;
    picked.add(day);
  }
  return picked.size ? { days: WEEK.filter((d) => picked.has(d)), time } : undefined;
}

/**
 * Moves a job inside working hours: days the Stick rests are dropped, and a time outside the hours becomes the day's
 * opening time. A job only on rest days moves to the first working day. No hours: nothing changes. Pure; tested.
 */
export function fitHours(when: { days: Day[]; time: string }, hours: Hours | null): { days: Day[]; time: string } {
  if (!hours) return when;
  const working = WEEK.filter((d) => hours.days[d]?.length);
  if (!working.length) return when;
  let days = when.days.filter((d) => working.includes(d));
  if (!days.length) days = [working[0]!];
  const inside = (d: Day, t: string) => hours.days[d]!.some(([from, to]) => t >= from && t < to);
  if (days.every((d) => inside(d, when.time))) return { days, time: when.time };
  // One time for every day: the latest opening among them, kept on the days it falls inside.
  const time = days.map((d) => hours.days[d]![0]![0]).sort().at(-1)!;
  return { days: days.filter((d) => inside(d, time)), time };
}

/** The job's schedule as one cron line. Pure; tested. */
export function cronOf(job: Pick<Job, "days" | "time">): string {
  const [h, m] = job.time.split(":").map(Number);
  const days = job.days.map((d) => DAYS.indexOf(d)).sort((a, b) => a - b);
  const field = days.length === 7 ? "*" : days.join(",") === "1,2,3,4,5" ? "1-5" : days.join(",");
  return `${m} ${h} * * ${field}`;
}

/** "- name | when | what" lines of a note, at most MAX_JOBS; a line that does not read is left out. Pure; tested. */
export function parseJobs(note: string, hours: Hours | null): Job[] {
  const out: Job[] = [];
  for (const raw of note.split("\n")) {
    const parts = raw.replace(/^\s*(?:[-*]|\d+\.)\s*/, "").split("|");
    if (parts.length < 3) continue;
    const name = parts[0]!.trim().slice(0, MAX_NAME);
    const when = parseWhen(parts[1]!);
    const what = parts.slice(2).join("|").trim();
    // A job too long to show whole is left out: the owner says yes to every word of it.
    if (!name || !when || !what || what.length > MAX_WHAT) continue;
    if (out.some((j) => j.name.toLowerCase() === name.toLowerCase())) continue;
    out.push({ name, ...fitHours(when, hours), what });
    if (out.length === MAX_JOBS) break;
  }
  return out;
}

// ---- prompts --------------------------------------------------------------------------------------

/** Asks one Stick for its offer. It only writes a note: no job is done and nothing is scheduled. `owner` is named only
 * when the business has more than one. Pure; tested. */
export function offerPrompt(app: string, label: string, routines: string[], owner: { userId: string; called?: string }): string {
  const who = owner.called ? `${owner.called}, one of the owners,` : "Your owner";
  return [
    `${who} has just connected ${label}, so you can use it for them from now on. Is there regular work in your role that you`,
    `could take on with it${owner.called ? `, for ${owner.called}` : ""}, the kind worth doing again every day or every week? Pick at most ${MAX_JOBS} jobs that would save your`,
    "owner real time in this business. Do not start any work now, schedule nothing yourself, and do not open the owner's",
    `messages or files for this. ${routines.length ? `You already do these, so do not offer them again: ${routines.join("; ")}.` : ""}`.trim(),
    `Write the jobs to your memory note ${offerPath(app, owner.userId)}, one line each and nothing else in it, exactly like this:`,
    "\n- short name | when | what you will do each time\n",
    "'when' is weekdays, daily, or days such as mon,thu, then a time as HH:MM inside your working hours, for example",
    `'weekdays 09:00'. The last part is one or two plain sentences, at most ${MAX_WHAT} characters, starting with 'I': your owner reads it on a card, and`,
    "if they say yes it is exactly what you will be told to do. Write the name and that part in the language your owner uses",
    "with you. If nothing regular fits your role, leave the note empty.",
    `Then reply with one short line: that ${label} is connected and that your offer of regular work follows on a card, for them`,
    "to say yes or not now. If you left the note empty, only say that you can use it when they need it.",
  ].join(" ");
}

/** The routine's prompt: the words the owner said yes to, and what that yes does not cover. Pure; tested. */
export function routinePrompt(job: Job, label: string): string {
  return [
    `Regular work your owner said yes to, "${job.name}": ${job.what}`,
    `You offered this when ${label} was connected; if it is not connected any more, say so in one line and stop.`,
    "If there is nothing to do this time, say nothing. The yes was for doing this work on time: still ask before anything",
    "is sent, paid, signed or deleted, as you always do.",
  ].join(" ");
}

// ---- passes and answers ------------------------------------------------------------------------

export type OfferDeps = {
  query: SqlQuery;
  leads: () => Promise<Stick[]>;
  /** The plugin apps, by id. */
  apps: string[];
  label: (app: string) => string;
  /** The people who own the business of this Stick. */
  owners: (lead: Stick) => Promise<OfferOwner[]>;
  /** Whether this owner has this app connected and may use it; undefined when Pulsar does not say. */
  connected: (lead: Stick, ownerId: string, app: string) => Promise<boolean | undefined>;
  startStick: (stick: Stick, prompt: string) => Promise<void>;
  /** The Stick's app list is read again at its next run, so it sees the app it was just asked about. */
  forget?: () => void;
};

async function ensureTables(query: SqlQuery): Promise<void> {
  await ensureTable(query, OWNER_APPS_TABLE_SQL);
  await ensureTable(query, ROUTINE_OFFERS_TABLE_SQL);
  await ensureTable(query, OFFERED_ROUTINES_TABLE_SQL);
}

async function teamOf(query: SqlQuery, spaceId: string): Promise<Candidate[]> {
  const assigned = new Set(
    ((await query(`SELECT bot_id FROM sticks_assignments WHERE space_id = $1`, [spaceId]).catch(() => [])) as Array<{ bot_id: string }>).map((r) => r.bot_id),
  );
  const rows = (await query(
    `SELECT id, "spaceId", "userId", "spawnKey", description, instructions FROM bots
      WHERE "spaceId" = $1 AND "archivedAt" IS NULL ORDER BY "createdAt" ASC, id ASC`,
    [spaceId],
  )) as Array<Omit<Candidate, "assigned">>;
  return rows.map((r) => ({ ...r, assigned: assigned.has(r.id) }));
}

/** Notes which apps turned connected for each owner and asks the Sticks they suit. Returns how many Sticks were asked. */
export async function askOnConnect(deps: OfferDeps, now: Date = new Date()): Promise<number> {
  const { query } = deps;
  await ensureTables(query);
  await query(`DELETE FROM sticks_offered_routines o WHERE NOT EXISTS (SELECT 1 FROM routines r WHERE r.id = o.routine_id)`, []);
  let asked = 0;
  for (const lead of await deps.leads()) {
    const owners = await deps.owners(lead);
    // Somebody who owns the business no more: their open cards go, and what was written down of their apps.
    const ids = owners.map((o) => o.userId);
    await query(`DELETE FROM sticks_routine_offers o USING bots b WHERE b.id = o.bot_id AND b."spaceId" = $1 AND o.decision IS NULL AND NOT (COALESCE(o.user_id, '') = ANY($2))`, [lead.spaceId, ids]);
    await query(`DELETE FROM sticks_owner_apps WHERE space_id = $1 AND NOT (user_id = ANY($2))`, [lead.spaceId, ids]);
    for (const owner of owners) asked += await askForOwner(deps, lead, { userId: owner.userId, ...(owners.length > 1 ? { called: owner.name } : {}) }, now);
  }
  return asked;
}

async function askForOwner(deps: OfferDeps, lead: Stick, owner: { userId: string; called?: string }, now: Date): Promise<number> {
  const { query } = deps;
  const of = [lead.spaceId, owner.userId];
  let asked = 0;
  const known = new Map(
    ((await query(`SELECT app, connected, due, asked_at FROM sticks_owner_apps WHERE space_id = $1 AND user_id = $2`, of)) as Array<{
      app: string;
      connected: boolean;
      due: boolean;
      asked_at: Date | string | null;
    }>).map((r) => [r.app, r]),
  );
  const born = known.size
    ? undefined
    : ((await query(`SELECT "createdAt" AS at FROM spaces WHERE id = $1`, [lead.spaceId])) as Array<{ at: Date | string }>)[0]?.at;
  const newSpace = born !== undefined && now.getTime() - new Date(born).getTime() < NEW_SPACE_MS;
  for (const app of deps.apps) {
    const is = await deps.connected(lead, owner.userId, app).catch(() => undefined);
    if (is === undefined) continue;
    const was = known.get(app);
    const askedLately = was?.asked_at != null && now.getTime() - new Date(was.asked_at).getTime() < REASK_DAYS * 86_400_000;
    const turnedOn = is && (was ? !was.connected : newSpace);
    const due = is && !askedLately && (turnedOn || was?.due === true);
    if (!was || was.connected !== is || was.due !== due) {
      await query(
        `INSERT INTO sticks_owner_apps (space_id, user_id, app, connected, due, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (space_id, user_id, app) DO UPDATE SET connected = EXCLUDED.connected, due = EXCLUDED.due, updated_at = EXCLUDED.updated_at`,
        [...of, app, is, due, now],
      );
    }
    // An offer that needs an app no longer connected could not be carried out: its card goes.
    if (!is && was?.connected) {
      await query(
        `DELETE FROM sticks_routine_offers o USING bots b WHERE b.id = o.bot_id AND b."spaceId" = $1 AND o.user_id = $2 AND o.app = $3 AND o.decision IS NULL`,
        [...of, app],
      );
    }
    if (!due) continue;
    const sticks = sticksFor(app, lead.id, await teamOf(query, lead.spaceId), owner.userId);
    if (!sticks.length) continue;
    // Marked before the runs start, so a failure never asks (and bills) the same Sticks again every pass.
    await query(`UPDATE sticks_owner_apps SET due = false, asked_at = $4 WHERE space_id = $1 AND user_id = $2 AND app = $3`, [...of, app, now]);
    deps.forget?.();
    for (const s of sticks) {
      // What it does for another owner may be offered to this one too.
      const routines = (await query(
        `SELECT name FROM routines r WHERE "botId" = $1 AND active = true AND NOT EXISTS (SELECT 1 FROM sticks_offered_routines o WHERE o.routine_id = r.id AND o.user_id <> $2) ORDER BY name LIMIT 20`,
        [s.id, owner.userId],
      )) as Array<{ name: string }>;
      await deps.startStick({ id: s.id, spaceId: s.spaceId, userId: s.userId }, offerPrompt(app, deps.label(app), routines.map((r) => r.name), owner));
      asked++;
    }
  }
  return asked;
}

/** Turns every filled offer note into one open card per Stick, app and owner (a newer note replaces an open card). */
export async function collectRoutineOffers(
  query: SqlQuery,
  notes: Pick<StickNotes, "written">,
  hoursOf: (botId: string) => Promise<Hours | null>,
  /** The clock of the Stick's business, for one without hours of its own such as the chief of staff. */
  zone: Zone,
  now: Date = new Date(),
): Promise<number> {
  await ensureTables(query);
  let made = 0;
  for (const n of await notes.written({ startsWith: ROUTINE_OFFER_PREFIX })) {
    await clearNote(query, n, now);
    const there = (await query(
      `SELECT c.app, c.user_id FROM bots b JOIN sticks_owner_apps c ON c.space_id = b."spaceId" WHERE b.id = $1 AND c.connected`,
      [n.botId],
    )) as Array<{ app: string; user_id: string }>;
    const of = there.find((c) => offerPath(c.app, c.user_id) === n.path);
    if (!of) continue;
    const hours = await hoursOf(n.botId);
    const jobs = parseJobs(n.content, hours);
    if (!jobs.length) continue;
    await query(`DELETE FROM sticks_routine_offers WHERE bot_id = $1 AND user_id = $2 AND app = $3 AND decision IS NULL`, [n.botId, of.user_id, of.app]);
    await query(`INSERT INTO sticks_routine_offers (id, bot_id, user_id, app, jobs, timezone, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`, [
      randomUUID(), n.botId, of.user_id, of.app, JSON.stringify(jobs), hours?.tz ?? (await zoneFor(zone, n.botId)), now,
    ]);
    made++;
  }
  return made;
}

type OfferRow = { id: string; bot_id: string; user_id: string; app: string; jobs: Job[] | string; timezone: string; created_at: Date | string };
const jobsOf = (r: Pick<OfferRow, "jobs">): Job[] => (typeof r.jobs === "string" ? (JSON.parse(r.jobs) as Job[]) : r.jobs);

const offerOf = (r: OfferRow, label: (app: string) => string): RoutineOffer => ({ id: r.id, botId: r.bot_id, app: r.app, label: label(r.app), jobs: jobsOf(r), at: new Date(r.created_at).toISOString() });

/** This owner's oldest open offer of one Stick, if any; the next one shows once it is answered. */
export async function openRoutineOffer(query: SqlQuery, botId: string, userId: string, label: (app: string) => string): Promise<RoutineOffer | null> {
  await ensureTables(query);
  const rows = (await query(
    `SELECT id, bot_id, user_id, app, jobs, timezone, created_at FROM sticks_routine_offers WHERE bot_id = $1 AND user_id = $2 AND decision IS NULL ORDER BY created_at ASC, id ASC LIMIT 1`,
    [botId, userId],
  )) as OfferRow[];
  return rows[0] ? offerOf(rows[0], label) : null;
}

/** This owner's oldest open offer of each Stick in a space, as `openRoutineOffer` gives it, the oldest first. */
export async function openRoutineOffers(query: SqlQuery, spaceId: string, userId: string, label: (app: string) => string): Promise<RoutineOffer[]> {
  await ensureTables(query);
  const rows = (await query(
    `SELECT DISTINCT ON (o.bot_id) o.id, o.bot_id, o.user_id, o.app, o.jobs, o.timezone, o.created_at FROM sticks_routine_offers o JOIN bots b ON b.id = o.bot_id
      WHERE b."spaceId" = $1 AND b."archivedAt" IS NULL AND o.user_id = $2 AND o.decision IS NULL ORDER BY o.bot_id, o.created_at ASC, o.id ASC`,
    [spaceId, userId],
  )) as OfferRow[];
  return rows.map((r) => offerOf(r, label)).sort((a, b) => a.at.localeCompare(b.at));
}

/** Which Stick this owner's offer belongs to, for the route's ownership check. Null when the offer is not theirs. */
export async function routineOfferBot(query: SqlQuery, id: string, userId: string): Promise<string | null> {
  await ensureTables(query);
  const rows = (await query(`SELECT bot_id FROM sticks_routine_offers WHERE id = $1 AND user_id = $2`, [id, userId])) as Array<{ bot_id: string }>;
  return rows[0]?.bot_id ?? null;
}

/**
 * The owner's answer: "start" with the positions of the jobs left ticked, or "not_now". Start makes one routine per
 * job, unless the Stick already has one of that name that is not another owner's. The routine is the Stick's own; whose
 * apps it opens is written down beside it. A repeat answer changes nothing.
 */
export async function answerRoutineOffer(
  query: SqlQuery,
  id: string,
  answer: { decision?: unknown; jobs?: unknown },
  label: (app: string) => string,
  wake: (routineId: string, at: Date) => Promise<unknown>,
  now: Date = new Date(),
): Promise<{ ok: boolean; started: number }> {
  const { decision } = answer;
  if (decision !== "start" && decision !== "not_now") throw new Error("decision must be start or not_now");
  const ticked = Array.isArray(answer.jobs) ? new Set(answer.jobs) : undefined;
  if (decision === "start" && !ticked?.size) throw new Error("jobs must list the jobs to start");
  await ensureTables(query);
  const rows = (await query(
    `UPDATE sticks_routine_offers SET decision = $2, answered_at = $3 WHERE id = $1 AND decision IS NULL
     RETURNING id, bot_id, user_id, app, jobs, timezone, created_at`,
    [id, decision, now],
  )) as OfferRow[];
  const r = rows[0];
  if (!r || decision !== "start") return { ok: true, started: 0 };
  let started = 0;
  try {
    const bot = ((await query(`SELECT "spaceId", "userId" FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [r.bot_id])) as Array<{ spaceId: string; userId: string }>)[0];
    if (!bot) return { ok: true, started };
    for (const job of jobsOf(r).filter((_, i) => ticked!.has(i))) {
      const same = (await query(
        `SELECT id FROM routines r WHERE "botId" = $1 AND name = $2 AND NOT EXISTS (SELECT 1 FROM sticks_offered_routines o WHERE o.routine_id = r.id AND o.user_id <> $3) LIMIT 1`,
        [r.bot_id, job.name, r.user_id],
      )) as unknown[];
      if (same.length) continue;
      const cron = cronOf(job);
      const next = nextCronDate(cron, now, r.timezone);
      const routineId = randomUUID();
      const prompt = routinePrompt(job, label(r.app));
      // Written first: a routine never exists without the owner it runs for.
      await query(`INSERT INTO sticks_offered_routines (routine_id, bot_id, user_id, prompt) VALUES ($1, $2, $3, $4)`, [routineId, r.bot_id, r.user_id, prompt]);
      await query(
        `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, "nextRunAt", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true, $9, $10, $10)`,
        [routineId, bot.spaceId, r.bot_id, bot.userId, job.name, prompt, [cron], r.timezone, next, now],
      );
      await wake(routineId, next);
      started++;
    }
  } catch (error) {
    // Open again, so the owner's yes is not lost; a job already made is found by its name on the next tap.
    await query(`UPDATE sticks_routine_offers SET decision = NULL, answered_at = NULL WHERE id = $1`, [id]);
    throw error;
  }
  return { ok: true, started };
}

/**
 * Work an owner started from a card before 27 Dec 2026, by a Stick without hours of its own such as the chief of staff, ran
 * on UTC: the 09:00 on the card was 11:00 in South Africa. It gets the business's clock once, while it is still as the card
 * said. Returns how many moved.
 */
export async function offeredOnOwnClock(query: SqlQuery, zone: Zone, wake: (routineId: string, at: Date) => Promise<unknown>, now: Date = new Date()): Promise<number> {
  await ensureTables(query);
  let moved = 0;
  const offers = (await query(`SELECT id, bot_id, user_id, jobs FROM sticks_routine_offers WHERE timezone = $1 AND decision IS DISTINCT FROM 'not_now'`, [OLD_ZONE])) as Array<Pick<OfferRow, "id" | "bot_id" | "user_id" | "jobs">>;
  for (const o of offers) {
    const timezone = await zoneFor(zone, o.bot_id);
    if (timezone === OLD_ZONE) continue;
    for (const job of jobsOf(o)) {
      const rows = (await query(
        `SELECT ${SCHEDULED_SQL} FROM routines r JOIN sticks_offered_routines s ON s.routine_id = r.id
          WHERE s.bot_id = $1 AND s.user_id = $2 AND r.name = $3 AND r.crons = $4 AND r.timezone = $5`,
        [o.bot_id, o.user_id, job.name, [cronOf(job)], OLD_ZONE],
      )) as Scheduled[];
      for (const r of rows) if (await reschedule(query, r, { cron: cronOf(job), timezone }, wake, now)) moved++;
    }
    await query(`UPDATE sticks_routine_offers SET timezone = $2 WHERE id = $1`, [o.id, timezone]);
  }
  return moved;
}
