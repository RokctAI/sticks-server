// The lead Stick's morning brief (owner's ruling of 27 Nov: "the highest role is the one that need to be
// proactive ... not every time a user will create a secretary"). The lead Stick is the top of the team: its chief of
// staff, or, where there is none, the first Stick that somebody made ("first created leads"). A Stick that the platform
// made for another job never leads, and neither does that of a sign-up chat that isn't finished, so a space can be without
// a lead, and then it gets no brief (business-chiefs.ts).
//
// The brief is an ordinary upstream routine on the lead Stick: every morning, weekends too (Ray 2026-12-27: "Yes, weekends
// too"), on the business's own clock, posting to the owner. Its prompt tells the Stick to stay short, to ask before anything
// leaves (Sticks ask, never take), and to take money totals from Pulsar, never to work them out. When it is skipped, and the
// question on Friday whether the owner wants it that weekend: weekend-brief.ts. Nothing here polls: it runs with the
// 15-minute defaults pass in engine.ts, after the boot pass.

import { boardCallRule } from "./boards.js";

import { leadAmong, type Rank } from "./business-chiefs.js";
import { followLead, giveRoutine, type Zone, zoneFor } from "./given-routines.js";
import { hubTeamSpace } from "./hub-team.js";
import type { App } from "./mail-tracking.js";
import { templateSpaces } from "./business-template-tables.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { notPrivateSql } from "./private-stick-key.js";

/** The name the brief is given under; the owner may give it another one (given-routines.ts). */
export const BRIEF_NAME = "Morning brief";
/** Every day, 07:30 local. */
export const BRIEF_CRON = "30 7 * * *";
/** Until 27 Dec 2026: weekdays only. */
export const OLD_BRIEF_CRONS = ["30 7 * * 1-5"] as const;
/**
 * Who the brief is for. Every plan briefs the owner, and every brief says how the business is doing (Ray 2026-12-09:
 * "the owner wants to know how they are performing"). When a Stick runs the company as operator, there is no owner
 * at the desk, so the brief goes to the shareholders instead and is about business performance. Operator mode is not
 * in the engine yet, so the engine asks for "owner" until it is.
 */
export type BriefAudience = "owner" | "shareholders";

/** The business performance part, the same on every plan. Numbers only from Pulsar, never worked out by the Stick. */
const PERFORMANCE = [
  "How the business is doing (from Pulsar only, never worked out yourself: revenue for yesterday, called by the name of that",
  "day, this month so far and the same point last month, money owed to us and overdue, money we owe that is due in the next",
  "seven days, and cash in the bank; one line on what moved and why, if Pulsar shows it). When nothing came in yesterday",
  "because the business was closed, say so in a few words and give the last day it was open instead, by name. After days without",
  "a brief, give each of those days in the same line. If Pulsar is not connected, leave this part out without comment.",
  // Revenue per person (Ray 2026-12-12, "ok"): leverage, so the owner sees growth that does not just add headcount.
  "Then one line on revenue per person: this month's revenue so far divided by the people on payroll in Pulsar HR",
  "(use the calculator, never work it out yourself), the number of Sticks working, and the share of finished work on",
  "the team board that Sticks did this month, such as 'R41,200 per person (6 people, 3 Sticks; Sticks did 58% of",
  "finished work)'. Leave the line out if Pulsar HR has no payroll.",
].join(" ");

/** How a brief for shareholders starts, in every wording of it. */
export const SHAREHOLDER_BRIEF_START = "Morning brief for the shareholders.";

/** `boards`: whether the brief carries the rule about calling a board; not in the hub team's space, which has none. */
export function briefPrompt(audience: BriefAudience, boards = true): string {
  const rule = boards ? [boardCallRule()] : [];
  if (audience === "shareholders") {
    return [
      `${SHAREHOLDER_BRIEF_START} You run the company as its operator; this brief is how the shareholders`,
      "know how the business is performing. Write one short message with three parts:",
      PERFORMANCE,
      "What you did since the last brief (decisions made and work finished, one line each), and Risks and asks",
      "(anything that needs a shareholder's yes, each one line, with what you propose). If nothing needs them, say so",
      "in one line. Never send, pay, sign or delete anything from this brief: ask first.",
      ...rule,
    ].join(" ");
  }
  return [
    "Morning brief for the owner. If you already gave the owner this brief today because they asked for it, write only what is",
    "new since then, in one or two lines, and nothing else. Look at what changed since the last brief: the team board, your inbox and the",
    "team's asks, and any connected plugins (Pulsar, email, calendar). Skip a plugin that is not connected, without comment. Write one short message with four parts, leaving out a",
    "part that has nothing except the first:",
    PERFORMANCE,
    "Needs you today (each item one line; when you can do it, draft it and raise an ask so the owner only taps yes),",
    "Calendar (today's meetings and any clash, with a proposed fix). End with one line on what you will keep",
    "watching. If nothing needs the owner, say so in one line. Never send, pay, sign or delete anything from this",
    "brief: ask first.",
    ...rule,
  ].join(" ");
}

/**
 * The lead Stick of each space that has one (leadAmong). The engine serves many tenants in one process (tenants.ts: one
 * organization and default space per tenant), so the lead is picked per space.
 */
export async function leadSticks(query: SqlQuery): Promise<Array<{ id: string; spaceId: string; userId: string }>> {
  const rows = (await query(
    `SELECT id, "spaceId", "userId", "spawnKey", description, "parentBotId" FROM bots WHERE "archivedAt" IS NULL AND ${notPrivateSql('"spawnKey"')} ORDER BY "createdAt" ASC, id ASC`,
    [],
  )) as Array<{ id: string; spaceId: string; userId: string } & Rank>;
  const bySpace = new Map<string, typeof rows>();
  for (const r of rows) {
    const team = bySpace.get(r.spaceId);
    if (team) team.push(r);
    else bySpace.set(r.spaceId, [r]);
  }
  return [...bySpace.values()].flatMap((team) => {
    const lead = leadAmong(team);
    return lead ? [{ id: lead.id, spaceId: lead.spaceId, userId: lead.userId }] : [];
  });
}

/**
 * Gives each space's lead Stick its morning brief, once ever (given-routines.ts). Returns how many were added. One the
 * owner paused, renamed or deleted stays that way.
 */
export async function ensureMorningBrief(
  query: SqlQuery,
  zone: Zone,
  wake: (routineId: string, at: Date) => Promise<unknown>,
  now: Date = new Date(),
  audience: BriefAudience = "owner",
): Promise<number> {
  let added = 0;
  const hub = await hubTeamSpace(query);
  const fromTemplate = await templateSpaces(query);
  const leads = await leadSticks(query);
  await followLead(query, leads, [BRIEF_NAME], wake, now);
  for (const lead of leads) {
    if (fromTemplate.has(lead.spaceId)) continue; // it reports on Fridays
    const prompt = briefPrompt(audience, lead.spaceId !== hub);
    const timezone = await zoneFor(zone, lead.id);
    const given = await giveRoutine(query, lead, { name: BRIEF_NAME, prompt, cron: BRIEF_CRON, was: OLD_BRIEF_CRONS, timezone, notify: true, leads: true }, wake, now);
    if (given.made) added++;
    // An unedited owner brief gets the current wording (the old one reported tender cards, which the platform posts
    // itself now); one the owner edited is left alone.
    else if (given.id && audience === "owner") {
      await query(
        `UPDATE routines SET prompt = $2 WHERE id = $1 AND prompt LIKE 'Morning brief for the owner.%'
           AND prompt LIKE '%End with one line on what you will keep watching.%'`,
        [given.id, prompt],
      );
    }
  }
  return added;
}

/** The inbox watch's name. It is made once the owner switches it on (mailbox-check.ts). */
export const INBOX_WATCH_NAME = "Inbox watch";
/**
 * Checked every 15 minutes by upstream's watch checker, without a model: the Stick only runs when a new unread
 * email arrives (tracked by message id), so a quiet inbox costs nothing.
 */
export const INBOX_WATCH = {
  kind: "tool",
  // The Gmail plugin's own search (plugins repo, Pulsar's shared connection; patch 0059 lets a watch call it).
  tool: "gmail_search",
  args: { query: "in:inbox is:unread newer_than:2d", limit: 20 },
  track: ["id"],
  everyMinutes: 15,
  loud: false,
} as const;
/** The same look in a mailbox that is not Gmail (email-plugin.ts). */
export const inboxWatch = (app: App) => (app === "gmail" ? INBOX_WATCH : ({ ...INBOX_WATCH, tool: "email_search", args: { limit: 20, unread_only: 1 }, track: ["uid"] } as const));
/** Only an email that is new in the list wakes the Stick. Without a condition one that goes from it, read or moved, does too. */
export const INBOX_WATCH_FILTER: Readonly<Record<App, unknown>> = { gmail: { watch: { contains: ['"id"'] } }, email: { watch: { contains: ['"uid"'] } } };
export const INBOX_WATCH_PROMPT = [
  "New email arrived in the owner's inbox. In this check you only read: you cannot sort, archive or send from here, so do",
  "not try. Go by the owner's email rules: plain-English rules the owner gave you (such as 'invoices get the Invoices",
  "label' or 'archive mail from the gym'), kept in your memory under 'Email rules'. When the owner tells you a new rule,",
  "or corrects you, save it there. Cold email is a first-time sender selling something the owner never asked for (sales",
  "pitches, agencies, lead lists, SEO offers): never reply to it, and count it in the morning brief so the owner can say",
  "'not cold' (then save that sender as a rule). Customers, suppliers, staff, banks, tax and tenders are never cold. Then",
  "for each message decide one of four, and stay silent unless it is the last two: ignore (newsletters, receipts,",
  "anything that needs nothing); keep for the morning brief; tell the owner now (one short message, only when it cannot",
  "wait for the brief, such as something due today or a clash); or offer to do it (put the draft reply, form or booking in",
  "your message and ask the owner to say yes here in the chat). When the owner says yes here, that is a new turn: then",
  "send it, or sort with gmail_sort (a rule's label, or the 'Cold email' label and archive; nothing is deleted). Offer to",
  "sort at most once a day, in one line. Unsubscribe only when the owner's own words ask for it, one sender at a time.",
  "Hand work that belongs to a teammate to that Stick. Never send, pay, sign or delete without the owner's yes.",
].join(" ");
export const inboxWatchPrompt = (app: App): string =>
  app === "gmail"
    ? INBOX_WATCH_PROMPT
    : INBOX_WATCH_PROMPT.replace("sort with gmail_sort (a rule's label, or the 'Cold email' label and archive; nothing is deleted)", "sort with email_move (a rule's folder, or the 'Cold email' folder; nothing is deleted)");

/**
 * Inbox watches made before the Gmail plugin called the old app tool; they move to gmail_search (no alias kept).
 * Returns how many were moved.
 */
export async function moveInboxWatches(query: SqlQuery): Promise<number> {
  const rows = (await query(
    `UPDATE routines SET watch = $1::jsonb, "updatedAt" = now() WHERE name = $2 AND watch->>'tool' = 'GMAIL_FETCH_EMAILS' RETURNING id`,
    [JSON.stringify(INBOX_WATCH), INBOX_WATCH_NAME],
  )) as unknown[];
  return rows.length;
}
