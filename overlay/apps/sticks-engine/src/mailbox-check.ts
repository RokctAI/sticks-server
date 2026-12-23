// The chief of staff may check an owner's mailbox by itself, once that owner has said yes (queue item 402, Ray
// 2026-12-22). Without a yes a Stick opens a mailbox only when its person asks (asker.ts).
//
// - The question is one card in the chief of staff's chat, posted by plain code when an owner has Gmail connected. Each
//   owner is asked about their own mailbox, and only that owner's answer counts. Nothing is read before it: the engine
//   only asks Pulsar whether Gmail is connected.
// - A yes starts two routines, the inbox watch (lead-stick.ts) and Waiting on replies (follow-up-watch.ts). They run as
//   the chief of staff's own user, whom Pulsar does not know. Only a call from one of these two routines, by that Stick,
//   for a tool that reads Gmail, is made in the owner's name (allowedInCheck). So nothing such a run starts, passes on or
//   schedules carries the owner's name with it. It cannot schedule anything at all (patch 0096). A ticket it writes on
//   the team board, or the work it is pushed on with, counts as the check too (run-from.ts), not as its person asking.
// - A check only reads. Sorting and sending stay with the owner: they answer in the chat, and that run is theirs.
// - Off stops it at once: every call looks here first, the routines stop, and a run that waits to start is dropped. The
//   owner switches it on the Gmail page in the app (GET and POST /internal/mailbox-check).
// - Gmail disconnected, or the owner no longer an owner: the yes is gone, and it is asked again if they come back.
import { randomUUID } from "node:crypto";

import { nextCronDate } from "../../../packages/core/src/routines/schedule.ts";
import { isChiefOfStaff } from "./company-vat.js";
import { FOLLOW_UP_CRON, FOLLOW_UP_NAME, FOLLOW_UP_PROMPT } from "./follow-up-watch.js";
import { BRIEF_NAME, INBOX_WATCH, INBOX_WATCH_NAME, INBOX_WATCH_PROMPT } from "./lead-stick.js";
import { MAILBOX_CHECK_TABLE_SQL } from "./mailbox-check-tables.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { PLUGIN_TOOL_INDEX } from "./plugin-tools.js";
import { ensureTable } from "./pulsar-link.js";
import { ownerName } from "./record-access.js";
import type { Lead, PostedAsk } from "./tender-asks.js";
import { REVIEW_NAME } from "./weekly-review.js";

/** What a check may call: Gmail's tools that only read. */
export const CHECK_TOOLS: ReadonlySet<string> = new Set([...PLUGIN_TOOL_INDEX].filter(([, x]) => x.plugin === "gmail" && !x.tool.write).map(([name]) => name));
/** The tools that set up or rewrite work for later. A check gets none: such work would go on after the check is off. */
export const NEW_WORK_TOOLS: readonly string[] = ["schedule_create", "schedule_update"];
/** Every tool that opens a person's mail, whichever app it is in. */
export const opensMail = (tool: string): boolean => /^(gmail|email)_/.test(tool) || /^m365_.*mail/.test(tool);
/** Routines the engine itself gives a chief of staff. Its person did not ask for them, so they open no mail unasked. */
const OWN_ROUTINES: ReadonlySet<string> = new Set([BRIEF_NAME, REVIEW_NAME, INBOX_WATCH_NAME, FOLLOW_UP_NAME]);

export const CHECK_ACTIONS = [
  { id: "check_mailbox", label: "Yes, check my mailbox" },
  { id: "not_now", label: "Not now" },
] as const;
export const CHECK_TASK = "May I check your mailbox by myself (posted without a model turn)";
export const CHECK_EVERY_MS = 60_000;

/** The card's words, and the same facts for the app, which shows them as a list in its own language. Pure; tested. */
export const checkCard = (owner: string): { text: string; detail: string } => ({ text: words(owner), detail: JSON.stringify({ mailbox_check: { owner, app: "Gmail" } }) });
const words = (owner: string): string =>
  [
    `${owner}, may I check your Gmail by myself? I only read: I never send, move or delete anything by myself.`,
    "I'd read new mail as it comes in, tell you what can't wait, and look for replies you're still waiting on.",
    "This chat is also open to the business's other owners and admins, so they can read what I tell you here.",
    "I read nothing until you say yes. You can switch it off any time in Plugins, on the Gmail page.",
  ].join("\n");

type State = "asked" | "on" | "off";
type Row = { bot_id: string; user_id: string; state: State; inbox_routine: string | null; replies_routine: string | null; run_id: string | null; message_id: string | null };
export type Owner = { userId: string; name: string };

export type CheckDeps = {
  query: SqlQuery;
  leads: () => Promise<Lead[]>;
  /** Whether this owner has Gmail connected and the plan has it; undefined when Pulsar does not say. Reads no mail. */
  connected: (stick: string, userId: string) => Promise<boolean | undefined>;
  timezone: string;
  wake: (routineId: string, at: Date) => Promise<unknown>;
  postAsk: (stick: Lead, text: string, detail: string) => Promise<PostedAsk | undefined>;
  postNote: (stick: Lead, text: string) => Promise<void>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
};

const rowsOf = async (query: SqlQuery, where: string, values: unknown[]): Promise<Row[]> => {
  await ensureTable(query, MAILBOX_CHECK_TABLE_SQL);
  return (await query(`SELECT bot_id, user_id, state, inbox_routine, replies_routine, run_id, message_id FROM sticks_mailbox_check WHERE ${where}`, values)) as Row[];
};
const rowOf = async (query: SqlQuery, bot: string, user: string) => (await rowsOf(query, "bot_id = $1 AND user_id = $2", [bot, user]))[0];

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

/** The people who own a business (record-access.ts ownerName), by the name the card calls them. */
export async function ownersOf(query: SqlQuery, org: string): Promise<Owner[]> {
  const people = (await query(`SELECT u.id, u.name FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = $1 ORDER BY m."createdAt" ASC, u.id ASC`, [org])) as Array<{ id: string; name: string | null }>;
  const out: Owner[] = [];
  for (const p of people) {
    const pulsar = await ownerName(query, org, p.id);
    // It goes on a card and into a prompt: one short line, nothing else.
    const called = (p.name !== p.id && p.name ? p.name : "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (pulsar) out.push({ userId: p.id, name: called || pulsar });
  }
  return out;
}

// ---- whose name a run's calls carry ------------------------------------------------------------------

export type Asked = { userId: string; routineId?: string };
/** The engine user a call is made for, and which tools that covers. Undefined: nobody. */
export type Caller = { userId: string; covers: (tool: string) => boolean };

/**
 * Who a run's calls are for. A person who asked: all their apps. One of the two checks: the owner who said yes, for
 * reading Gmail only, and only by the Stick they said yes to. A routine the engine gave the chief of staff: its person,
 * without their mail unless they said yes, and with nothing set up for later.
 */
export async function callerFor(query: SqlQuery, stick: string, asked: Asked | undefined): Promise<Caller | undefined> {
  if (!asked) return undefined;
  if (!asked.routineId) return { userId: asked.userId, covers: () => true };
  const check = (await rowsOf(query, "inbox_routine = $1 OR replies_routine = $1", [asked.routineId]))[0];
  if (check) {
    if (check.bot_id !== stick || !(await saidYes(query, check.bot_id, check.user_id))) return undefined;
    return { userId: check.user_id, covers: (tool) => CHECK_TOOLS.has(tool) };
  }
  const [routine] = (await query(`SELECT "botId", name FROM routines WHERE id = $1`, [asked.routineId])) as Array<{ botId: string; name: string }>;
  if (!routine || !OWN_ROUTINES.has(routine.name) || !(await isChiefOfStaff(query, routine.botId))) return { userId: asked.userId, covers: () => true };
  const mail = routine.botId === stick && (await saidYes(query, stick, asked.userId));
  // What such a routine set up for later would run as that person's own wish, with their mail, also after a no or off.
  return { userId: asked.userId, covers: (tool) => !NEW_WORK_TOOLS.includes(tool) && (!opensMail(tool) || (mail && CHECK_TOOLS.has(tool))) };
}

/** Whether this owner's yes stands now: switched on, and still an owner of the Stick's business. */
export async function saidYes(query: SqlQuery, stick: string, userId: string): Promise<boolean> {
  if ((await rowOf(query, stick, userId))?.state !== "on") return false;
  const [at] = (await query(`SELECT s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1 AND b."archivedAt" IS NULL`, [stick])) as Array<{ org: string }>;
  return at !== undefined && (await ownerName(query, at.org, userId)) !== undefined;
}

// ---- on and off ----------------------------------------------------------------------------------------

/** Told to the Stick with every check, after the routine's own words. */
const whose = (owner: string) => ` This check is of ${owner}'s mailbox. ${owner} said yes to it and can switch it off in Plugins, on the Gmail page: say so when they ask.`;

async function startRoutine(deps: CheckDeps, stick: Lead, had: string | null, make: { name: string; prompt: string; cron?: string; watch?: unknown }, now: Date): Promise<string> {
  const { query } = deps;
  const next = make.cron ? nextCronDate(make.cron, now, deps.timezone) : new Date(now.getTime() + 2_000);
  // The watch starts from a fresh reading, so mail that came while it was off does not wake it.
  const again = had
    ? ((await query(
        `UPDATE routines SET active = true, prompt = $2, "nextRunAt" = $3, "watchState" = NULL, "updatedAt" = $4 WHERE id = $1 AND "botId" = $5 AND "userId" = $6 RETURNING id`,
        [had, make.prompt, next, now, stick.id, stick.userId],
      )) as unknown[])
    : [];
  const id = again.length ? had! : randomUUID();
  if (!again.length) {
    await query(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, watch, "nextRunAt", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, false, $9::jsonb, $10, $11, $11)`,
      [id, stick.spaceId, stick.id, stick.userId, make.name, make.prompt, make.cron ? [make.cron] : [], deps.timezone, make.watch ? JSON.stringify(make.watch) : null, next, now],
    );
  }
  await deps.wake(id, next);
  return id;
}

async function turnOn(deps: CheckDeps, stick: Lead, owner: Owner, now: Date): Promise<void> {
  const { query } = deps;
  const had = await rowOf(query, stick.id, owner.userId);
  const inbox = await startRoutine(deps, stick, had?.inbox_routine ?? null, { name: INBOX_WATCH_NAME, prompt: INBOX_WATCH_PROMPT + whose(owner.name), watch: INBOX_WATCH }, now);
  const replies = await startRoutine(deps, stick, had?.replies_routine ?? null, { name: FOLLOW_UP_NAME, prompt: FOLLOW_UP_PROMPT + whose(owner.name), cron: FOLLOW_UP_CRON }, now);
  await query(
    `INSERT INTO sticks_mailbox_check (bot_id, user_id, state, inbox_routine, replies_routine, answered_at) VALUES ($1, $2, 'on', $3, $4, $5)
     ON CONFLICT (bot_id, user_id) DO UPDATE SET state = 'on', inbox_routine = $3, replies_routine = $4, answered_at = $5, run_id = NULL, message_id = NULL`,
    [stick.id, owner.userId, inbox, replies, now],
  );
}

/** Stops the two routines and drops their runs that have not started. The row is written first: calls look at it. */
async function turnOff(query: SqlQuery, bot: string, userId: string, now: Date): Promise<void> {
  await ensureTable(query, MAILBOX_CHECK_TABLE_SQL);
  const [row] = (await query(
    `INSERT INTO sticks_mailbox_check (bot_id, user_id, state, answered_at) VALUES ($1, $2, 'off', $3)
     ON CONFLICT (bot_id, user_id) DO UPDATE SET state = 'off', answered_at = $3, run_id = NULL, message_id = NULL
     RETURNING inbox_routine, replies_routine`,
    [bot, userId, now],
  )) as Array<Pick<Row, "inbox_routine" | "replies_routine">>;
  for (const id of [row?.inbox_routine, row?.replies_routine]) {
    if (!id) continue;
    await query(`UPDATE routines SET active = false, "nextRunAt" = NULL, "updatedAt" = $2 WHERE id = $1`, [id, now]);
    await query(`UPDATE tasks SET status = 'cancelled', "updatedAt" = $2 WHERE status = 'queued' AND id IN (SELECT "taskId" FROM runs WHERE "routineId" = $1 AND status = 'queued' AND "startedAt" IS NULL)`, [id, now]);
    await query(`UPDATE runs SET status = 'cancelled', "completedAt" = $2, "updatedAt" = $2 WHERE "routineId" = $1 AND status = 'queued' AND "startedAt" IS NULL`, [id, now]);
  }
}

const closeCard = async (deps: CheckDeps, row: Row | undefined, answer: string) => {
  if (row?.run_id && row.message_id) await deps.closeAsk({ runId: row.run_id, messageId: row.message_id, answer });
};
const forget = (query: SqlQuery, row: Row) => query(`DELETE FROM sticks_mailbox_check WHERE bot_id = $1 AND user_id = $2`, [row.bot_id, row.user_id]);

/** Checks made before owners were asked: they stop. A yes makes new ones. */
async function stopOldChecks(query: SqlQuery, stick: Lead, now: Date): Promise<void> {
  await query(
    `UPDATE routines SET active = false, "nextRunAt" = NULL, "updatedAt" = $2
      WHERE "botId" = $1 AND active AND ((name = $3 AND prompt LIKE 'New email arrived in the owner''s inbox.%') OR (name = $4 AND prompt LIKE 'Waiting on replies.%'))
        AND NOT EXISTS (SELECT 1 FROM sticks_mailbox_check c WHERE routines.id IN (c.inbox_routine, c.replies_routine))`,
    [stick.id, now, INBOX_WATCH_NAME, FOLLOW_UP_NAME],
  );
}

/** One pass: asks each owner with Gmail connected once, and ends a yes that no longer stands. Returns who was asked. */
export async function mailboxPass(deps: CheckDeps, now: Date = new Date()): Promise<string[]> {
  const { query } = deps;
  await ensureTable(query, MAILBOX_CHECK_TABLE_SQL);
  const asked: string[] = [];
  const team = await chiefs(query, await deps.leads());
  const standing = new Set<string>();
  for (const stick of team) {
    await stopOldChecks(query, stick, now);
    for (const owner of await ownersOf(query, stick.org)) {
      standing.add(`${stick.id} ${owner.userId}`);
      const is = await deps.connected(stick.id, owner.userId).catch(() => undefined);
      const row = await rowOf(query, stick.id, owner.userId);
      if (is === false && row && row.state !== "off") {
        await turnOff(query, stick.id, owner.userId, now);
        await closeCard(deps, row, "changed");
        await forget(query, row);
      }
      if (is !== true || row) continue;
      const { text, detail } = checkCard(owner.name);
      const card = await deps.postAsk(stick, text, detail);
      if (!card) continue;
      await query(
        `INSERT INTO sticks_mailbox_check (bot_id, user_id, state, run_id, message_id) VALUES ($1, $2, 'asked', $3, $4) ON CONFLICT (bot_id, user_id) DO NOTHING`,
        [stick.id, owner.userId, card.runId, card.messageId],
      );
      asked.push(owner.userId);
    }
  }
  // An owner who is one no more, or a Stick that is no longer the chief of staff.
  for (const row of await rowsOf(query, "true", [])) {
    if (standing.has(`${row.bot_id} ${row.user_id}`)) continue;
    await turnOff(query, row.bot_id, row.user_id, now);
    await closeCard(deps, row, "changed");
    await forget(query, row);
  }
  return asked;
}

// ---- answers ---------------------------------------------------------------------------------------------

export type CheckAnswer = { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string };

const stickOf = async (query: SqlQuery, id: string) =>
  ((await query(`SELECT b.id, b."spaceId", b."userId", s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [id])) as Array<Lead & { org: string }>)[0];

/** The ask-answer hook: true when the answer was one of these cards', false for any other card. */
export async function answerCheckCard(deps: CheckDeps, input: CheckAnswer, now: Date = new Date()): Promise<boolean> {
  const { query } = deps;
  const row = (await rowsOf(query, "run_id = $1 AND message_id = $2", [input.runId, input.messageId]))[0];
  if (!row) return false;
  const stick = await stickOf(query, row.bot_id);
  if (!stick || stick.spaceId !== input.spaceId || row.state !== "asked") return true;
  const yes = input.answer === CHECK_ACTIONS[0].id;
  if (!yes && input.answer !== CHECK_ACTIONS[1].id) return true;
  const owner = (await ownersOf(query, stick.org)).find((o) => o.userId === row.user_id);
  if (!owner) return true; // the next pass takes the card away
  if (input.answeredByUserId !== owner.userId) {
    await deps.postNote(stick, `Only ${owner.name} can answer this, because it is their mailbox. Nothing was read.`);
    return true;
  }
  if (yes) await turnOn(deps, stick, owner, now);
  else await turnOff(query, row.bot_id, row.user_id, now);
  await closeCard(deps, row, input.answer);
  await deps.postNote(
    stick,
    yes
      ? `Thank you, ${owner.name}. I'll read your new mail from now on. You can switch this off any time in Plugins, on the Gmail page.`
      : `Okay, ${owner.name}. I won't check it by myself and I won't ask again. You can switch it on in Plugins, on the Gmail page, and you can always ask me to look.`,
  );
  return true;
}

/** What the app's Gmail page shows this person: their own switch, or nothing when it is not theirs to set. */
export async function checkSwitch(deps: CheckDeps, org: string, userId: string): Promise<{ stick: Lead; owner: Owner; on: boolean } | undefined> {
  const owner = (await ownersOf(deps.query, org)).find((o) => o.userId === userId);
  const stick = owner && (await chiefs(deps.query, await deps.leads())).find((s) => s.org === org);
  if (!owner || !stick) return undefined;
  if ((await rowOf(deps.query, stick.id, userId))?.state === "on") return { stick, owner, on: true };
  return (await deps.connected(stick.id, userId).catch(() => undefined)) === true ? { stick, owner, on: false } : undefined;
}

/** The owner's own switch. Undefined when this person has none to set. Off always works. */
export async function setCheck(deps: CheckDeps, org: string, userId: string, on: boolean, now: Date = new Date()): Promise<{ on: boolean } | undefined> {
  const at = await checkSwitch(deps, org, userId);
  if (!at) return undefined;
  if (at.on === on) return { on };
  const row = await rowOf(deps.query, at.stick.id, userId);
  if (on) await turnOn(deps, at.stick, at.owner, now);
  else await turnOff(deps.query, at.stick.id, userId, now);
  await closeCard(deps, row, on ? CHECK_ACTIONS[0].id : CHECK_ACTIONS[1].id);
  return { on };
}
