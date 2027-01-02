// The chief of staff reads every new email in an owner's mailbox and says what can't wait, once that owner has switched it
// on (queue item 402, Ray 2026-12-22). Off is how it starts, and nobody is asked about it: every email it reads costs the
// business credits, and the app says so before it goes on (Ray 2026-12-24: "Leave the check and just make it off by default
// and warn about token when it's being enabled"). What Sticks wait for is found without it (mail-tracking.ts). Without the
// switch a Stick opens a mailbox only when its person asks (asker.ts).
//
// - Each owner has their own switch, for their own mailbox, on the app's Gmail page and on its page for another mailbox
//   (GET and POST /internal/mailbox-check).
// - On starts the inbox watch (lead-stick.ts), and with Gmail also Waiting on replies (follow-up-watch.ts). They run as
//   the chief of staff's own user, whom Pulsar does not know. Only a call from one of these routines, by that Stick,
//   for a tool that reads that mailbox, is made in the owner's name (callerFor). So nothing such a run starts, passes on or
//   schedules carries the owner's name with it. It cannot schedule anything at all (patch 0096). A ticket it writes on
//   the team board, or the work it is pushed on with, counts as the check too (run-from.ts), not as its person asking.
// - Nothing else the engine gives or starts by itself opens mail either, for a Stick that its owner hired (agent queue item
//   1154): the team's meetings, the Friday report, the market check, a board that sits, a question from another business.
// - A check only reads. Sorting and sending stay with the owner: they answer in the chat, and that run is theirs.
// - Off stops it at once: every call looks here first, the routines stop, and a run that waits to start is dropped.
// - Mailbox disconnected, or the owner no longer an owner: it is off.
// - The inbox watch is the check. Removed on the Stick's Routines page or in the chat, the switch goes off with it, so it
//   never says on while nobody reads the mail (agent queue item 1151). Without Waiting on replies the check goes on.
import { randomUUID } from "node:crypto";

import { nextCronDate } from "../../../packages/core/src/routines/schedule.ts";
import { isChiefOfStaff } from "./company-vat.js";
import { OLD_ZONE, reschedule, type Scheduled, SCHEDULED_SQL } from "./given-routines.js";
import { GIVEN_ROUTINES_TABLE_SQL } from "./given-routines-tables.js";
import { FOLLOW_UP_CRON, FOLLOW_UP_NAME, FOLLOW_UP_PROMPT } from "./follow-up-watch.js";
import { BRIEF_NAME, INBOX_WATCH_FILTER, INBOX_WATCH_NAME, inboxWatch, inboxWatchPrompt } from "./lead-stick.js";
import { type App, APPS } from "./mail-tracking.js";
import { MAILBOX_CHECK_TABLE_SQL } from "./mailbox-check-tables.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { MARKET_WATCH_ROUTINE, MARKET_WATCH_SPAWN_PREFIX } from "./market-watch.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { PLUGIN_TOOL_INDEX } from "./plugin-tools.js";
import { ensureTable } from "./pulsar-link.js";
import { ownerName } from "./record-access.js";
import { BUG_RUN_NAME, RELIABILITY_ENGINEER_SPAWN_KEY } from "./reliability-engineer-stick.js";
import { MEETINGS } from "./rhythm.js";
import type { Lead } from "./tender-asks.js";
import { startedBy } from "./routine-offers-tables.js";
import { REVIEW_NAME } from "./weekly-review.js";

/** What a check may call: the tools of that mailbox that only read. */
export const CHECK_TOOLS: Readonly<Record<App, ReadonlySet<string>>> = {
  gmail: new Set([...PLUGIN_TOOL_INDEX].filter(([, x]) => x.plugin === "gmail" && !x.tool.write).map(([name]) => name)),
  email: new Set(["email_search", "email_read", "email_open_file", "email_folders", "email_senders", "email_unsubscribed"]),
};
/** The tools that set up or rewrite work for later, start it in another company (chief-talk.ts), clear projects away
 *  (project-clearing.ts), send a quote or an invoice (send-paper.ts), change products (save-products.ts) or write down a sale (record-sale.ts). A check gets none: such work would go on after the check is off, or nobody asked for it. */
export const NEW_WORK_TOOLS: readonly string[] = ["schedule_create", "schedule_update", "track_email", "ask_chief", "archive_project", "delete_project", "send_paper", "save_products", "record_sale"];
/** Every tool that opens a person's mail, whichever app it is in. */
export const opensMail = (tool: string): boolean => /^(gmail|email)_/.test(tool) || /^m365_.*mail/.test(tool);
/** Routines the engine itself gives a chief of staff. Its person did not ask for them, so they open no mail unasked. */
const OWN_ROUTINES: ReadonlySet<string> = new Set([BRIEF_NAME, REVIEW_NAME, INBOX_WATCH_NAME, FOLLOW_UP_NAME]);
const MEETING_NAMES: ReadonlySet<string> = new Set(MEETINGS.map((m) => m.name));

/**
 * Whether the engine gave the Stick this work by itself: by the note of it (given-routines.ts), whatever it is called
 * today and whichever Stick has it. One from before that was written down goes by its name, on the Stick that gets it. A
 * meeting that was given once and taken off, and that the owner asked for again, is the owner's own.
 */
async function engineGave(query: SqlQuery, routineId: string): Promise<{ botId: string } | undefined> {
  await ensureTable(query, GIVEN_ROUTINES_TABLE_SQL);
  const [r] = (await query(
    `SELECT r."botId", r.name, b."spawnKey" AS key,
            EXISTS (SELECT 1 FROM sticks_given_routines g WHERE g.routine_id = r.id) AS given,
            EXISTS (SELECT 1 FROM sticks_given_routines g WHERE g.bot_id = r."botId" AND g.name = r.name) AS noted
       FROM routines r JOIN bots b ON b.id = r."botId" WHERE r.id = $1`,
    [routineId],
  )) as Array<{ botId: string; name: string; key: string | null; given: boolean; noted: boolean }>;
  if (!r) return undefined;
  // The hub's reliability engineer is woken with the words of an error, which can come from anybody.
  if (r.given || (r.key === RELIABILITY_ENGINEER_SPAWN_KEY && r.name === BUG_RUN_NAME)) return r;
  if (r.name === MARKET_WATCH_ROUTINE) return !r.noted && r.key?.startsWith(MARKET_WATCH_SPAWN_PREFIX) ? r : undefined;
  if (!OWN_ROUTINES.has(r.name) && (r.noted || !MEETING_NAMES.has(r.name))) return undefined;
  return (await isChiefOfStaff(query, r.botId)) ? r : undefined;
}

export const CHECK_EVERY_MS = 60_000;

type State = "asked" | "on" | "off";
type Row = { bot_id: string; user_id: string; app: App; state: State; inbox_routine: string | null; replies_routine: string | null; run_id: string | null; message_id: string | null };
export type Owner = { userId: string; name: string };

export type CheckDeps = {
  query: SqlQuery;
  leads: () => Promise<Lead[]>;
  /** Whether this owner has that mailbox connected and the plan has it; undefined when Pulsar does not say. Reads no mail. */
  connected: (stick: string, userId: string, app: App) => Promise<boolean | undefined>;
  /** The clock of the business this Stick is in (day-limit.ts clockOf). */
  timezone: (stickId: string) => Promise<string>;
  wake: (routineId: string, at: Date) => Promise<unknown>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
};

const rowsOf = async (query: SqlQuery, where: string, values: unknown[]): Promise<Row[]> => {
  await ensureTable(query, MAILBOX_CHECK_TABLE_SQL);
  return (await query(`SELECT bot_id, user_id, app, state, inbox_routine, replies_routine, run_id, message_id FROM sticks_mailbox_check WHERE ${where}`, values)) as Row[];
};
const rowOf = async (query: SqlQuery, bot: string, user: string, app: App) => (await rowsOf(query, "bot_id = $1 AND user_id = $2 AND app = $3", [bot, user, app]))[0];

/** Each business's chief of staff, past sign-up: the lead Stick of one of its spaces. The hub's senior one comes first. */
async function chiefs(query: SqlQuery, leads: Lead[]): Promise<Array<Lead & { org: string }>> {
  const byOrg = new Map<string, Lead & { org: string; at: number }>();
  for (const lead of leads) {
    const [r] = (await query(`SELECT b."spawnKey" AS key, b."createdAt" AS at, s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [lead.id])) as Array<{
      key: string | null;
      at: Date | string;
      org: string;
    }>;
    if (!r || (r.key ?? "").startsWith(ONBOARDING_SPAWN_KEY) || !(await isChiefOfStaff(query, lead.id))) continue;
    const at = r.key === SENIOR_CHIEF_SPAWN_KEY ? 0 : new Date(r.at).getTime();
    const other = byOrg.get(r.org);
    if (!other || at < other.at) byOrg.set(r.org, { ...lead, org: r.org, at });
  }
  return [...byOrg.values()];
}

/** The people who own a business (record-access.ts ownerName), by the name a Stick calls them. */
export async function ownersOf(query: SqlQuery, org: string): Promise<Owner[]> {
  const people = (await query(`SELECT u.id, u.name FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = $1 ORDER BY m."createdAt" ASC, u.id ASC`, [org])) as Array<{ id: string; name: string | null }>;
  const out: Owner[] = [];
  for (const p of people) {
    const pulsar = await ownerName(query, org, p.id);
    // It goes into a prompt: one short line, nothing else.
    const called = (p.name !== p.id && p.name ? p.name : "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (pulsar) out.push({ userId: p.id, name: called || pulsar });
  }
  return out;
}

// ---- whose name a run's calls carry ------------------------------------------------------------------

/** `unasked`: the engine started it by itself, and `userId` is only whose Stick it is (asker.ts). */
export type Asked = { userId: string; routineId?: string; unasked?: true };
/** The engine user a call is made for, and which tools that covers. Undefined: nobody. */
export type Caller = { userId: string; covers: (tool: string) => boolean };

/**
 * Who a run's calls are for. A person who asked: all their apps. A check: the owner who switched it on, for reading that
 * mailbox only, and only by the chief of staff they switched it on for. Regular work an owner said yes to on a card
 * (routine-offers.ts): that owner, while they own the business. A routine the engine gave a Stick: its person, without
 * their mail unless they switched a check of it on, and with nothing set up for later. A run nobody asked for: the same,
 * and no mail with the switch on either, because its words can come from another business.
 */
export async function callerFor(query: SqlQuery, stick: string, asked: Asked | undefined): Promise<Caller | undefined> {
  if (!asked) return undefined;
  if (asked.unasked) return { userId: asked.userId, covers: (tool) => !NEW_WORK_TOOLS.includes(tool) && !opensMail(tool) };
  if (!asked.routineId) return { userId: asked.userId, covers: () => true };
  const check = (await rowsOf(query, "inbox_routine = $1 OR replies_routine = $1", [asked.routineId]))[0];
  if (check) {
    if (check.bot_id !== stick || !(await saidYes(query, check.bot_id, check.user_id, check.app))) return undefined;
    return { userId: check.user_id, covers: (tool) => CHECK_TOOLS[check.app].has(tool) };
  }
  const starter = await startedBy(query, asked.routineId);
  if (starter) return (await ownsBusinessOf(query, stick, starter)) ? { userId: starter, covers: () => true } : undefined;
  const gift = await engineGave(query, asked.routineId);
  if (!gift) return { userId: asked.userId, covers: () => true };
  const mail: App[] = [];
  if (gift.botId === stick) for (const app of APPS) if (await saidYes(query, stick, asked.userId, app)) mail.push(app);
  // What such a routine set up for later would run as that person's own wish, with their mail, also after a no or off.
  return { userId: asked.userId, covers: (tool) => !NEW_WORK_TOOLS.includes(tool) && (!opensMail(tool) || mail.some((app) => CHECK_TOOLS[app].has(tool))) };
}

/** Whether this owner's switch is on now, and they are still an owner of the Stick's business. */
export async function saidYes(query: SqlQuery, stick: string, userId: string, app: App): Promise<boolean> {
  return (await rowOf(query, stick, userId, app))?.state === "on" && ownsBusinessOf(query, stick, userId);
}

/** Whether this person is an owner of the Stick's business now. */
async function ownsBusinessOf(query: SqlQuery, stick: string, userId: string): Promise<boolean> {
  const [at] = (await query(`SELECT s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1 AND b."archivedAt" IS NULL`, [stick])) as Array<{ org: string }>;
  return at !== undefined && (await ownerName(query, at.org, userId)) !== undefined;
}

// ---- on and off ----------------------------------------------------------------------------------------

/** Told to the Stick with every check, after the routine's own words. */
const whose = (owner: string, app: App) =>
  ` This check is of ${owner}'s mailbox. ${owner} switched it on and can switch it off in Plugins, on the ${app === "gmail" ? "Gmail" : "Email"} page: say so when they ask.`;

async function startRoutine(deps: CheckDeps, stick: Lead, had: string | null, make: { name: string; prompt: string; cron?: string; watch?: unknown; filter?: unknown }, now: Date): Promise<string> {
  const { query } = deps;
  const timezone = await deps.timezone(stick.id);
  const next = make.cron ? nextCronDate(make.cron, now, timezone) : new Date(now.getTime() + 2_000);
  // The watch starts from a fresh reading, so mail that came while it was off does not wake it.
  const again = had
    ? ((await query(
        `UPDATE routines SET active = true, prompt = $2, "nextRunAt" = $3, "watchState" = NULL, "updatedAt" = $4, "eventFilters" = $7::jsonb, timezone = $8 WHERE id = $1 AND "botId" = $5 AND "userId" = $6 RETURNING id`,
        [had, make.prompt, next, now, stick.id, stick.userId, JSON.stringify(make.filter ?? {}), timezone],
      )) as unknown[])
    : [];
  const id = again.length ? had! : randomUUID();
  if (!again.length) {
    await query(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, watch, "nextRunAt", "createdAt", "updatedAt", "eventFilters")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, false, $9::jsonb, $10, $11, $11, $12::jsonb)`,
      [id, stick.spaceId, stick.id, stick.userId, make.name, make.prompt, make.cron ? [make.cron] : [], timezone, make.watch ? JSON.stringify(make.watch) : null, next, now, JSON.stringify(make.filter ?? {})],
    );
  }
  await deps.wake(id, next);
  return id;
}

async function turnOn(deps: CheckDeps, stick: Lead, owner: Owner, app: App, now: Date): Promise<void> {
  const { query } = deps;
  const had = await rowOf(query, stick.id, owner.userId, app);
  const told = whose(owner.name, app);
  const inbox = await startRoutine(deps, stick, had?.inbox_routine ?? null, { name: INBOX_WATCH_NAME, prompt: inboxWatchPrompt(app) + told, watch: inboxWatch(app), filter: INBOX_WATCH_FILTER[app] }, now);
  // Only Gmail can say which of the owner's own emails nobody answered (gmail_awaiting_reply).
  const replies = app === "gmail" ? await startRoutine(deps, stick, had?.replies_routine ?? null, { name: FOLLOW_UP_NAME, prompt: FOLLOW_UP_PROMPT + told, cron: FOLLOW_UP_CRON }, now) : null;
  await query(
    `INSERT INTO sticks_mailbox_check (bot_id, user_id, app, state, inbox_routine, replies_routine, answered_at) VALUES ($1, $2, $3, 'on', $4, $5, $6)
     ON CONFLICT (bot_id, user_id, app) DO UPDATE SET state = 'on', inbox_routine = $4, replies_routine = $5, answered_at = $6, run_id = NULL, message_id = NULL`,
    [stick.id, owner.userId, app, inbox, replies, now],
  );
}

/** Stops the routines and drops their runs that have not started. The row is written first: calls look at it. */
async function turnOff(query: SqlQuery, bot: string, userId: string, app: App, now: Date): Promise<void> {
  await ensureTable(query, MAILBOX_CHECK_TABLE_SQL);
  const [row] = (await query(
    `INSERT INTO sticks_mailbox_check (bot_id, user_id, app, state, answered_at) VALUES ($1, $2, $4, 'off', $3)
     ON CONFLICT (bot_id, user_id, app) DO UPDATE SET state = 'off', answered_at = $3, run_id = NULL, message_id = NULL
     RETURNING inbox_routine, replies_routine`,
    [bot, userId, now, app],
  )) as Array<Pick<Row, "inbox_routine" | "replies_routine">>;
  for (const id of [row?.inbox_routine, row?.replies_routine]) {
    if (!id) continue;
    await query(`UPDATE routines SET active = false, "nextRunAt" = NULL, "updatedAt" = $2 WHERE id = $1`, [id, now]);
    await query(`UPDATE tasks SET status = 'cancelled', "updatedAt" = $2 WHERE status = 'queued' AND id IN (SELECT "taskId" FROM runs WHERE "routineId" = $1 AND status = 'queued' AND "startedAt" IS NULL)`, [id, now]);
    await query(`UPDATE runs SET status = 'cancelled', "completedAt" = $2, "updatedAt" = $2 WHERE "routineId" = $1 AND status = 'queued' AND "startedAt" IS NULL`, [id, now]);
  }
}

const closeCard = async (deps: CheckDeps, row: Row) => {
  if (row.run_id && row.message_id) await deps.closeAsk({ runId: row.run_id, messageId: row.message_id, answer: "changed" });
};
const forget = (query: SqlQuery, row: Row) => query(`DELETE FROM sticks_mailbox_check WHERE bot_id = $1 AND user_id = $2 AND app = $3`, [row.bot_id, row.user_id, row.app]);

/** Checks made before each owner had a switch: they stop. The switch makes new ones. */
async function stopOldChecks(query: SqlQuery, stick: Lead, now: Date): Promise<void> {
  await query(
    `UPDATE routines SET active = false, "nextRunAt" = NULL, "updatedAt" = $2
      WHERE "botId" = $1 AND active AND ((name = $3 AND prompt LIKE 'New email arrived in the owner''s inbox.%') OR (name = $4 AND prompt LIKE 'Waiting on replies.%'))
        AND NOT EXISTS (SELECT 1 FROM sticks_mailbox_check c WHERE routines.id IN (c.inbox_routine, c.replies_routine))`,
    [stick.id, now, INBOX_WATCH_NAME, FOLLOW_UP_NAME],
  );
}

/** Watches from before 2026-12-25 also woke the Stick when an email was read or moved: a turn paid for nothing. */
async function onlyNewMail(query: SqlQuery): Promise<void> {
  await query(
    `UPDATE routines SET "eventFilters" = $1::jsonb, "updatedAt" = now() WHERE id IN (SELECT inbox_routine FROM sticks_mailbox_check WHERE app = 'gmail') AND "eventFilters" = '{}'::jsonb`,
    [JSON.stringify(INBOX_WATCH_FILTER.gmail)],
  );
}

/** Waiting on replies from before 27 Dec 2026 ran on UTC: 10:00 there was noon in South Africa (given-routines.ts). */
async function repliesOnOwnClock(deps: CheckDeps, now: Date): Promise<void> {
  const rows = (await deps.query(
    `SELECT ${SCHEDULED_SQL}, c.bot_id FROM sticks_mailbox_check c JOIN routines r ON r.id = c.replies_routine WHERE r.timezone = $1 AND r.crons = $2`,
    [OLD_ZONE, [FOLLOW_UP_CRON]],
  )) as Array<Scheduled & { bot_id: string }>;
  for (const r of rows) {
    const timezone = await deps.timezone(r.bot_id);
    if (timezone !== OLD_ZONE) await reschedule(deps.query, r, { cron: FOLLOW_UP_CRON, timezone }, deps.wake, now);
  }
}

/** Whether a check that is on has lost its inbox watch, so that nothing reads new mail any more. */
const watchGone = async (query: SqlQuery, row: Row): Promise<boolean> =>
  row.state === "on" && !((await query(`SELECT 1 FROM routines WHERE id = $1`, [row.inbox_routine])) as unknown[]).length;

/** One pass: ends a check that no longer stands, and takes back the question cards of before. Nobody is asked anything. */
export async function mailboxPass(deps: CheckDeps, now: Date = new Date()): Promise<void> {
  const { query } = deps;
  await ensureTable(query, MAILBOX_CHECK_TABLE_SQL);
  await onlyNewMail(query);
  await repliesOnOwnClock(deps, now);
  const owners = new Set<string>();
  for (const stick of await chiefs(query, await deps.leads())) {
    await stopOldChecks(query, stick, now);
    for (const owner of await ownersOf(query, stick.org)) owners.add(`${stick.id} ${owner.userId}`);
  }
  for (const row of await rowsOf(query, "true", [])) {
    // An owner who is one no more, a Stick that is no longer the chief of staff, or a mailbox that was disconnected.
    const stands = owners.has(`${row.bot_id} ${row.user_id}`) && (row.state === "off" || (row.state === "on" && (await deps.connected(row.bot_id, row.user_id, row.app).catch(() => undefined)) !== false));
    if (stands) {
      if (await watchGone(query, row)) await turnOff(query, row.bot_id, row.user_id, row.app, now);
      continue;
    }
    await turnOff(query, row.bot_id, row.user_id, row.app, now);
    await closeCard(deps, row);
    await forget(query, row);
  }
}

// ---- the owner's switch ----------------------------------------------------------------------------------

/** What the app's page of that mailbox shows this person: their own switch, or nothing when it is not theirs to set. */
export async function checkSwitch(deps: CheckDeps, org: string, userId: string, app: App): Promise<{ stick: Lead; owner: Owner; on: boolean } | undefined> {
  const owner = (await ownersOf(deps.query, org)).find((o) => o.userId === userId);
  const stick = owner && (await chiefs(deps.query, await deps.leads())).find((s) => s.org === org);
  if (!owner || !stick) return undefined;
  const row = await rowOf(deps.query, stick.id, userId, app);
  if (row?.state === "on") {
    if (!(await watchGone(deps.query, row))) return { stick, owner, on: true };
    await turnOff(deps.query, stick.id, userId, app, new Date());
  }
  return (await deps.connected(stick.id, userId, app).catch(() => undefined)) === true ? { stick, owner, on: false } : undefined;
}

/** The owner's own switch. Undefined when this person has none to set. Off always works. */
export async function setCheck(deps: CheckDeps, org: string, userId: string, app: App, on: boolean, now: Date = new Date()): Promise<{ on: boolean } | undefined> {
  const at = await checkSwitch(deps, org, userId, app);
  if (!at) return undefined;
  if (at.on === on) return { on };
  if (on) await turnOn(deps, at.stick, at.owner, app, now);
  else await turnOff(deps.query, at.stick.id, userId, app, now);
  return { on };
}
