// A business that starts from a template (agent queue items 1314 and 1329; Ray 2027-01-02: "should we ask them to choose
// from template before they signup?", and "Build it"). Somebody without a business yet picks one that Sticks know how to
// run, and finds its team ready when the business opens, in place of one chief of staff and a list to hire from.
//
// Picked on usesticks.com before the sign-up (the hub sends it with the business, POST /internal/tenants), or by the owner
// in the app, on Set up this business. The first pick stands: the hub says it again at every start, and somebody who said
// in the app that they have a business already is not asked again.
//
// What is made, once: the Sticks that start with the template, under the chief of staff; the plan in the chief's memory and
// what it must always know in its instructions; and a weekly plan on Mondays. What another business's chief gets besides
// is left out (business-template-tables.ts). The Sticks that join later are hired like any other, with the owner's yes, and
// which records each of them may open is the owner's to say (record-access.ts).
import { randomBytes } from "node:crypto";
import { BUSINESS_TEMPLATE_TABLE_SQL, templateSpaces } from "./business-template-tables.js";
import { applyCompanyBlock, COMPANY_PLAN_PATH, companyOfferText, findStartTemplate, startBlock, startPlanDocument, startTemplates, type StartTemplate } from "./company-templates.js";
import { MAX_INSTRUCTIONS } from "./first-boot.js";
import { followLead, giveRoutine, type Zone, zoneFor } from "./given-routines.js";
import { GIVEN_ROUTINES_TABLE_SQL } from "./given-routines-tables.js";
import { BRIEF_NAME, leadSticks } from "./lead-stick.js";
import { MARKET_WATCH_ROUTINE } from "./market-watch.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { fixedId, makeMember } from "./preset-teams.js";
import { ensureTable } from "./pulsar-link.js";
import { REVIEW_NAME } from "./weekly-review.js";

export const WEEKLY_PLAN = "Weekly plan";
/** Mondays 08:30, half an hour after the day starts, on the business's own clock. */
export const WEEKLY_PLAN_CRON = "30 8 * * 1";

const COLORS = ["#7C5CBF", "#C4622D", "#3A7D5C", "#B0476B", "#4A6FA5", "#8A6D3B"];

type Row = { template: string; ready: boolean };

async function rowOf(query: SqlQuery, spaceId: string): Promise<Row | undefined> {
  await ensureTable(query, BUSINESS_TEMPLATE_TABLE_SQL);
  const rows = (await query(`SELECT template, ready_at IS NOT NULL AS ready FROM sticks_business_template WHERE space_id = $1`, [spaceId])) as Row[];
  return rows[0];
}

/** The template this business picked, whether its team is made yet or not. */
export async function templateOf(query: SqlQuery, spaceId: string): Promise<StartTemplate | undefined> {
  const row = await rowOf(query, spaceId);
  return row?.template ? findStartTemplate(row.template) : undefined;
}

/** Keeps what was picked before the sign-up. Only a template we have, and never over an earlier pick. */
export async function keepPicked(query: SqlQuery, spaceId: string, picked: unknown): Promise<boolean> {
  if (typeof picked !== "string" || !findStartTemplate(picked)) return false;
  await ensureTable(query, BUSINESS_TEMPLATE_TABLE_SQL);
  const kept = (await query(`INSERT INTO sticks_business_template (space_id, template) VALUES ($1, $2) ON CONFLICT (space_id) DO NOTHING RETURNING 1`, [spaceId, picked])) as unknown[];
  return kept.length > 0;
}

const memberId = (spaceId: string, t: StartTemplate, title: string) => fixedId(`sticks-template-team:${spaceId}:${t.id}:${title}`);
const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-");

const RULES =
  "You report to the chief of staff, who runs this business, and hand your work back to it. What you need to know of the " +
  "business, ask it. Ask before anything that cannot be undone or costs money. Work only when there is work: every Stick " +
  "shares the plan's credits. You are a Stick, never a bot, and you never name the engine.";

/** What a Stick that starts with the template is told. Pure; tested. */
export function memberInstructions(t: StartTemplate, title: string): string {
  const seat = t.team.find((r) => r.title === title)!;
  return [`You are the ${title.toLowerCase()} of this business, which was started from the template "${t.name}". ${t.summary} You are the one who ${seat.duties}.`, t.ready.work[title]!, RULES].join("\n\n");
}

/**
 * Makes the team of the picked template under this chief of staff, once. Answers the template when it was made now. Cut off
 * halfway, the next call finishes it: each Stick has the same id every time, and the row is marked last.
 */
export async function setUpTemplate(query: SqlQuery, spaceId: string, chief: { id: string; userId: string }, now: Date = new Date()): Promise<StartTemplate | undefined> {
  const row = await rowOf(query, spaceId);
  const t = row && !row.ready && row.template ? findStartTemplate(row.template) : undefined;
  if (!t) return undefined;
  for (const [i, seat] of t.team.slice(1).filter((r) => r.starts).entries()) {
    const stick = { id: memberId(spaceId, t, seat.title), spaceId, userId: chief.userId };
    const words = { key: slug(seat.title), role: seat.title, purpose: capital(seat.duties), color: COLORS[i % COLORS.length]!, instructions: memberInstructions(t, seat.title) };
    await makeMember(query, stick, words, `template-team:${t.id}:${words.key}:${spaceId}`, chief.id, chief.id, now);
  }
  await query(
    `INSERT INTO memory_documents (id, "spaceId", "userId", "botId", scope, path, content, revision, "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, 'bot', $5, $6, 1, $7, $7)
     ON CONFLICT ("spaceId", scope, "botId", path) DO UPDATE SET content = EXCLUDED.content, revision = memory_documents.revision + 1, "updatedAt" = EXCLUDED."updatedAt"`,
    [randomBytes(12).toString("hex"), spaceId, chief.userId, chief.id, COMPANY_PLAN_PATH, startPlanDocument(t), now],
  );
  await tellChief(query, chief.id, t, now);
  await restOtherWork(query, spaceId, now);
  await query(`UPDATE sticks_business_template SET ready_at = $2 WHERE space_id = $1`, [spaceId, now]);
  return t;
}

const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** The template's words in the chief's instructions, in place of the offer of ready-made teams. An edit made meanwhile stays. */
async function tellChief(query: SqlQuery, chiefId: string, t: StartTemplate, now: Date): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const [bot] = (await query(`SELECT instructions FROM bots WHERE id = $1`, [chiefId])) as Array<{ instructions: string | null }>;
    if (!bot) return;
    const was = bot.instructions ?? "";
    const next = applyCompanyBlock(was.replace(companyOfferText(), "").replace(/\n{3,}/g, "\n\n"), startBlock(t)).trim();
    if (next.length > MAX_INSTRUCTIONS) throw new Error("the chief of staff's instructions have no room for the template");
    const done = (await query(`UPDATE bots SET instructions = $2, "updatedAt" = $4 WHERE id = $1 AND COALESCE(instructions, '') = $3 RETURNING id`, [chiefId, next, was, now])) as unknown[];
    if (done.length) return;
  }
  throw new Error("the chief of staff's instructions kept changing");
}

/** A business that had its chief before the owner picked: the regular work that it was given and that a template leaves out rests. */
async function restOtherWork(query: SqlQuery, spaceId: string, now: Date): Promise<void> {
  await ensureTable(query, GIVEN_ROUTINES_TABLE_SQL);
  await query(
    `UPDATE routines r SET active = false, "nextRunAt" = NULL, "updatedAt" = $3 FROM sticks_given_routines g
      WHERE r."spaceId" = $1 AND g.routine_id = r.id AND g.bot_id = r."botId" AND g.name = ANY($2) AND r.active`,
    [spaceId, [BRIEF_NAME, REVIEW_NAME, MARKET_WATCH_ROUTINE], now],
  );
}

/** The Monday plan of every business that was started from a template, given once (given-routines.ts). */
export async function ensureTemplateWork(query: SqlQuery, zone: Zone, wake: (routineId: string, at: Date) => Promise<unknown>, now: Date = new Date()): Promise<number> {
  const from = await templateSpaces(query);
  if (!from.size) return 0;
  const leads = (await leadSticks(query)).filter((l) => from.has(l.spaceId));
  await followLead(query, leads, [WEEKLY_PLAN], wake, now);
  let added = 0;
  for (const lead of leads) {
    const t = await templateOf(query, lead.spaceId);
    if (!t) continue;
    const gift = { name: WEEKLY_PLAN, prompt: t.ready.weeklyPlan, cron: WEEKLY_PLAN_CRON, timezone: await zoneFor(zone, lead.id), notify: false, leads: true };
    if ((await giveRoutine(query, lead, gift, wake, now)).made) added += 1;
  }
  return added;
}

// ---- the owner's choice in the app -------------------------------------------------------------------

export type TemplateChoice = {
  /** What was picked: a template's id, '' for "I have a business", null while nobody said. */
  chosen: string | null;
  /** Its team is made, so there is nothing left to choose. */
  ready: boolean;
  templates: Array<{ id: string; name: string; what: string; sticks: number; start: number; made: string; credits: StartTemplate["ready"]["credits"] }>;
};

export async function templateChoice(query: SqlQuery, spaceId: string): Promise<TemplateChoice> {
  const row = await rowOf(query, spaceId);
  return {
    chosen: row?.template ?? null,
    ready: row?.ready === true,
    templates: startTemplates().map((t) => ({
      id: t.id, name: t.name, what: t.summary, sticks: t.team.length, start: 1 + t.team.slice(1).filter((r) => r.starts).length, made: t.ready.made, credits: t.ready.credits,
    })),
  };
}

export type Chosen = { status: 200 | 400 | 409; made?: StartTemplate; chief?: { id: string; spaceId: string; userId: string } };

/**
 * The owner's pick in the app; '' says that they have a business already. Refused once a team is made: taking one apart
 * again is the owner's own doing, Stick by Stick.
 */
export async function chooseTemplate(query: SqlQuery, spaceId: string, picked: unknown, now: Date = new Date()): Promise<Chosen> {
  if (typeof picked !== "string" || (picked && !findStartTemplate(picked))) return { status: 400 };
  const chief = (await leadSticks(query)).find((l) => l.spaceId === spaceId);
  if (picked && !chief) return { status: 409 };
  await ensureTable(query, BUSINESS_TEMPLATE_TABLE_SQL);
  const kept = (await query(
    `INSERT INTO sticks_business_template (space_id, template, chosen_at) VALUES ($1, $2, $3)
     ON CONFLICT (space_id) DO UPDATE SET template = EXCLUDED.template, chosen_at = EXCLUDED.chosen_at WHERE sticks_business_template.ready_at IS NULL RETURNING 1`,
    [spaceId, picked, now],
  )) as unknown[];
  if (!kept.length) return { status: 409 };
  const made = picked && chief ? await setUpTemplate(query, spaceId, chief, now) : undefined;
  return { status: 200, ...(made && chief ? { made, chief } : {}) };
}

const lower = (words: string) => words.charAt(0).toLowerCase() + words.slice(1);

/** What the chief of staff writes once the team that the owner picked in the app is there. Pure; tested. */
export function teamHereText(t: StartTemplate): string {
  return `Your team for the ${lower(t.name)} is here. I plan the week on Mondays and report to you on Fridays. First question: ${lower(t.ready.questions[0]!)}`;
}

/** What it says of the template in its first hello (first-hello.ts). Pure; tested. */
export function helloOfTemplate(t: StartTemplate): string {
  return `Your team for the ${lower(t.name)} is here and ready to start. First question: ${lower(t.ready.questions[0]!)}`;
}
