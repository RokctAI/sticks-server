// A card that waits for a person also stands in the chat of the chief of staff they talk to, and one answer closes it
// everywhere. Plain code copies the question: no model turn, no credits. Built by Claude Duet, 2027-01-02.
//
// Two places ("chief" and "senior"):
//   - In a business: work that its chief of staff passed on to another Stick. That Stick's card stands in the chief's chat too
//     (Ray 2027-01-02: "if cards comes to chief and I accept in chief their choice need to relay back to where it came from so I
//     don't go to that chat and find ask there"). Until then the chief only said in words that a card waits in the other chat.
//     Cards that no chief handed on stay where they are (Ray 2027-01-02: "If I see from any bot it will flood and invites
//     micromanaging").
//   - From the platform owner's own companies to their senior chief of staff (Ray 2027-01-01): what a company's chief of staff
//     asks, and what a Stick under it asks in work that the owner asked the senior one for.
//
//   - Only the platform owner has a senior chief of staff, and only their own companies count: where they are the owner,
//     never a customer's business they look after. Checked when the card is copied and again when it is answered.
//   - Nothing of the other chat comes along: only the question, as its own card words it. A chief of staff doesn't read the copy
//     in its own business (displayOnly); it hears that a card stands there and that only a press answers it (relayNote).
//   - The answer is given to the card it was copied from, as that person, through the same door as an answer there, so every
//     check on an answer holds. Only a press answers a copy; words typed in the chat go to the chief of staff, who can't say
//     yes for anybody. One exception, as in the chat of the Stick that asked (open-cards.ts): a plain typed yes right under a
//     card for a change of a teammate is the person's own answer to it (typedYes).
//   - Some cards can't be answered from a copy: a password, a picture to look at from another business, an app to connect, a
//     paper whose look is picked, a tender. In a business the chief of staff then says in words where it waits, as before. Of a
//     tender nothing is said (Ray 2026-12-23: finds stay with the company's own chief of staff); of the others one line in the
//     senior one's chat says who waits for what, and where.
import type { AnswerRunInput } from "../../../packages/db/src/threads/thread-ask.ts";
import { type HandedDeps, type HandedOn, handedOn, seniorAsked } from "./handed-on.js";
import { type Block, isMap, openBlock, type WaitingRow, words } from "./home.js";
import { plainYes } from "./open-cards.js";
import { seniorChiefOfOwner } from "./new-business-news.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { ownerName } from "./record-access.js";
import { kindOf, teamOf } from "./rooms.js";
import type { Lead, PostedAsk } from "./tender-asks.js";
import { ensureTenantsTable } from "./tenants.js";
import { answerCard, answerValue } from "./waiting.js";
import { isBusinessChief, isSenior } from "./weekly-briefing.js";

export const RELAY_EVERY_MS = 20_000;
/** An older question isn't brought along any more, so the first look doesn't fill the chat. */
export const RELAY_MAX_AGE_MS = 3 * 24 * 60 * 60_000;
/** Who talks with the Stick right now sees the card there. After this long it comes to the senior chief of staff too. */
export const RELAY_WATCHED_MS = 10 * 60_000;
const MAX_PER_LOOK = 10;
const MAX_WORDS = 5_000;
export const RELAY_TASK = "A card from one of the owner's companies (posted without a model turn)";
export const HANDED_TASK = "A card of a Stick that works on something this chief of staff passed on (posted without a model turn)";

/** place: whose chat the copy is in. copy_run "" while the card is being written; a line has no run. state: open, answered or
 *  closed. */
export const RELAYED_ASKS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_relayed_asks (
  message_id text PRIMARY KEY,
  run_id text NOT NULL,
  org_id text NOT NULL,
  user_id text NOT NULL,
  copy_run text NOT NULL DEFAULT '',
  copy_message text NOT NULL DEFAULT '',
  copy_user text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now()
)`;
/** Engine 1.43.0 and older knew the senior chief of staff's chat only, one copy of a card. */
export const RELAYED_PLACE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'sticks_relayed_asks' AND column_name = 'place') THEN
    ALTER TABLE sticks_relayed_asks ADD COLUMN place text NOT NULL DEFAULT 'senior';
    ALTER TABLE sticks_relayed_asks DROP CONSTRAINT IF EXISTS sticks_relayed_asks_pkey;
    ALTER TABLE sticks_relayed_asks ADD PRIMARY KEY (message_id, place);
  END IF;
END $$`;

export type RelayDeps = HandedDeps & {
  query: SqlQuery;
  env?: NodeJS.ProcessEnv;
  /** Everything that waits for this person (home.ts). */
  waiting: (userId: string) => Promise<WaitingRow[]>;
  /** The blocks of a message, to see what became of its question; undefined when it is gone. */
  blocksOf: (messageId: string) => Promise<unknown[] | undefined>;
  /** The company's name in its own Pulsar, or "" when that can't be asked now. */
  businessName: (org: string) => Promise<string>;
  postCard: (senior: Lead, blocks: unknown[], task: string) => Promise<PostedAsk | undefined>;
  postNote: (senior: Lead, text: string) => Promise<void>;
  closeAsk: (a: PostedAsk & { answer: string }) => Promise<void>;
  /** Upstream's own answer to a card, and the run's next step; false when the card no longer waits. */
  answer: (input: AnswerRunInput) => Promise<boolean>;
  now?: () => Date;
};

type Place = "chief" | "senior";
type Relayed = { place: Place; message_id: string; run_id: string; org_id: string; user_id: string; copy_run: string; copy_message: string; copy_user: string; state: string };

const line = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 80);
/** A standing rule is given where the whole card stands, never from a copy. */
const STANDING = /^always|^allow_any|any[-_]?site/i;

function jsonDetail(b: Block): Block | undefined {
  if (b.detailFormat !== "code") return undefined;
  try {
    const d: unknown = JSON.parse(words(b.detail));
    return isMap(d) ? d : undefined;
  } catch {
    return undefined;
  }
}

/** What the chat of a chief of staff shows of this question: a card, one line, or nothing. `business` is the company's name, for
 *  the senior one; undefined in the business itself. Pure; tested. */
export function relayOf(row: WaitingRow, business?: string): { card: Block } | { note: string } | undefined {
  const b = row.block;
  if (isMap(b.tender) || b.displayOnly === true || b.relayed === true) return undefined;
  const here = business === undefined;
  const who = here ? line(row.waiting.stick.name) : `${line(row.waiting.stick.name)} of ${line(business)}`;
  const where = row.team ? `in the team chat ${line(row.team.name)}` : `in the chat with ${line(row.waiting.stick.name)}`;
  const card = answerCard(row);
  const facts = jsonDetail(b);
  const options = card.options.filter((o) => !STANDING.test(o.id));
  const draft = card.draft ? [card.draft.to && `To: ${card.draft.to}`, card.draft.subject && `Subject: ${card.draft.subject}`, card.draft.body].filter(Boolean).join("\n\n") : "";
  // A question may hold the whole email already (ask-words.ts).
  const text = [card.full, card.draft && card.draft.body && card.full.includes(card.draft.body) ? "" : draft || card.detail].filter(Boolean).join("\n\n");
  const onlyThere =
    card.in_app || !options.length || !card.full || text.length > MAX_WORDS || text.endsWith("…") || (!here && b.picture !== undefined) || b.print !== undefined ||
    (facts !== undefined && !isMap(facts.record_access));
  if (onlyThere) return { note: `${who} waits for you: ${row.waiting.question || "a card"}\n\nThis one is answered ${where}.` };
  const about = `${line(here ? row.waiting.stick.name : business)}: ${words(b.about) || row.waiting.question}`.slice(0, 240);
  const more = { ...(here ? { displayOnly: true } : {}), ...(b.picture === undefined ? {} : { picture: b.picture }), ...(b.recommend === false ? { recommend: false } : {}) };
  return { card: { kind: "ask", text: `${who} asks: ${text}`, about, relayed: true, status: "pending", actions: options, ...more } };
}

/** What a copy is closed with once the question was answered, or ended, at its own place. Pure; tested. */
export function closedWith(blocks: unknown[] | undefined): string {
  const ask = (blocks ?? []).filter(isMap).find((b) => b.kind === "ask" && (b.status === "answered" || b.dismissed === true));
  if (!ask) return "No longer open";
  if (ask.expired === true) return "Not done: nobody answered in time";
  const answer = words(ask.answer);
  if (!answer || ask.dismissed === true) return "No longer open";
  // A draft is sent as the person left it, and a standing yes is a yes here.
  if (answer.startsWith("{") || STANDING.test(answer)) return "allow";
  return answer.length > 200 ? `${answer.slice(0, 199)}…` : answer;
}

const own = async (query: SqlQuery, org: string, userId: string): Promise<boolean> => (await ownerName(query, org, userId)) !== undefined;
const ready = async (query: SqlQuery): Promise<void> => {
  await ensureTable(query, RELAYED_ASKS_TABLE_SQL);
  await ensureTable(query, RELAYED_PLACE_SQL);
};

/** Takes the copies of this question that are still open, all at once, so that two presses in two places count once. */
const takeAll = async (query: SqlQuery, message: string, state: "answered" | "closed"): Promise<Relayed[]> =>
  (await query(`UPDATE sticks_relayed_asks SET state = $2 WHERE message_id = $1 AND state = 'open' AND copy_run <> '' RETURNING *`, [message, state])) as Relayed[];

async function closeCopies(deps: RelayDeps, message: string, said?: string): Promise<number> {
  const copies = await takeAll(deps.query, message, "closed");
  if (!copies.length) return 0;
  const answer = said ?? closedWith(await deps.blocksOf(message));
  for (const a of copies) await deps.closeAsk({ runId: a.copy_run, messageId: a.copy_message, answer });
  return copies.length;
}

/** Writes one copy. Kept before it is written, so it can't come twice; taken out again when it could not be written. False when
 *  it stands there already. `relay` undefined keeps only that this question is not for that chat. */
async function copyTo(deps: RelayDeps, place: Place, row: WaitingRow, org: string, userId: string, to: Lead, relay: ReturnType<typeof relayOf>, task: string): Promise<boolean> {
  const { query } = deps;
  const message = row.waiting.message;
  const mine = (await query(
    `INSERT INTO sticks_relayed_asks (message_id, place, run_id, org_id, user_id, copy_user, state) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING 1`,
    [message, place, row.run, org, userId, to.userId, relay && "card" in relay ? "open" : "closed"],
  )) as unknown[];
  if (!mine.length || !relay) return false;
  try {
    if ("note" in relay) await deps.postNote(to, relay.note);
    else {
      const posted = await deps.postCard(to, [relay.card], task);
      if (!posted) throw new Error("the chief of staff has no chat");
      await query(`UPDATE sticks_relayed_asks SET copy_run = $3, copy_message = $4 WHERE message_id = $1 AND place = $2`, [message, place, posted.runId, posted.messageId]);
    }
    return true;
  } catch (error) {
    await query(`DELETE FROM sticks_relayed_asks WHERE message_id = $1 AND place = $2 AND copy_run = ''`, [message, place]);
    throw error;
  }
}

const standsAt = async (query: SqlQuery, message: string, place: Place): Promise<Relayed | undefined> =>
  ((await query(`SELECT * FROM sticks_relayed_asks WHERE message_id = $1 AND place = $2`, [message, place])) as Relayed[])[0];

/** The chief of staff who passed this work on, and the chat they hear of it in; undefined when no chief did, or when the question
 *  is a chief's own. */
async function chiefBehind(query: SqlQuery, org: string, h: Awaited<ReturnType<typeof handedOn>>): Promise<Lead | undefined> {
  const isChief = async (id: string) => {
    const [stick] = await teamOf(query, org, id);
    return stick && (isSenior(stick) || isBusinessChief(stick)) ? stick : undefined;
  };
  if (!h.run || !h.steps.length || (await isChief(h.run.botId))) return undefined;
  for (const step of h.steps) {
    const chief = await isChief(step.botId);
    if (!chief) continue;
    // A Stick hears by itself that the work it handed to another waits. What came another way only follows a person's own wish.
    if (!h.person && !(h.told && step === h.steps[0])) return undefined;
    // A chat of one member with the Stick, where it keeps those apart; else the Stick's own.
    const [own] = (await query(`SELECT t.id FROM runs r JOIN threads t ON t.id = r."threadId" WHERE r.id = $1 AND t."memberUserId" = $2`, [step.id, h.run.userId])) as Array<{ id: string }>;
    return { id: chief.id, spaceId: chief.spaceId, userId: h.run.userId, ...(own ? { threadId: own.id } : {}) };
  }
  return undefined;
}

/** A question in the chat of the chief of staff who passed the work on. Answers that chief of staff when the card stands there. */
async function toChief(deps: RelayDeps, row: WaitingRow, userId: string): Promise<{ chief: string; fresh: boolean } | undefined> {
  const { query } = deps;
  const [at] = (await query(`SELECT "organizationId" AS org FROM spaces WHERE id = $1`, [row.space])) as Array<{ org: string }>;
  if (!at) return undefined;
  const to = await chiefBehind(query, at.org, await handedOn(deps, row.run));
  if (!to) return undefined;
  const relay = relayOf(row);
  if (!relay || "note" in relay) return undefined;
  const fresh = await copyTo(deps, "chief", row, at.org, userId, to, relay, HANDED_TASK);
  return fresh || (await standsAt(query, row.waiting.message, "chief"))?.state === "open" ? { chief: to.id, fresh } : undefined;
}

/** For the notice to a Stick that the work it handed over waits (patch 0175): true when the card itself stands in its chat now, so
 *  nothing has to be said about it. */
export async function standsWith(deps: RelayDeps, wait: { run: string; userId: string; requester: string }): Promise<boolean> {
  await ready(deps.query);
  const row = (await deps.waiting(wait.userId)).find((r) => r.run === wait.run);
  return !!row && (await toChief(deps, row, wait.userId))?.chief === wait.requester;
}

/** Waits that were looked at and belong in no chief of staff's chat, so each is followed back once. */
const looked = new WeakMap<SqlQuery, Map<string, string>>();

/** Cards that no notice brought along: one that took an older card's place, a ticket, one from before this. */
async function handedPass(deps: RelayDeps, now: number, done: { copied: number }): Promise<void> {
  const { query } = deps;
  const waits = (await query(
    `SELECT r.id AS run, r."userId" AS "userId", r."updatedAt"::text AS at FROM runs r
      WHERE r.status = 'waiting_input' AND r.trigger IN ('bot_message', 'helper', 'tickets', 'follow_up') AND r."updatedAt" > $1`,
    [new Date(now - RELAY_MAX_AGE_MS)],
  )) as Array<{ run: string; userId: string; at: string }>;
  const before = looked.get(query);
  const seen = new Map<string, string>();
  for (const w of waits) if (before?.get(w.run) === w.at) seen.set(w.run, w.at);
  looked.set(query, seen);
  const fresh = waits.filter((w) => !seen.has(w.run));
  for (const userId of new Set(fresh.map((w) => w.userId))) {
    const rows = await deps.waiting(userId);
    for (const w of fresh.filter((x) => x.userId === userId)) {
      if (done.copied >= MAX_PER_LOOK) return;
      const row = rows.find((r) => r.run === w.run);
      if (row && (await toChief(deps, row, userId))?.fresh) done.copied++;
      seen.set(w.run, w.at);
    }
  }
}

/** One look: copies what is new, and closes the copies of what was answered at its own place. Answers how many of each. */
export async function relayPass(deps: RelayDeps): Promise<{ copied: number; closed: number }> {
  const { query } = deps;
  const now = (deps.now?.() ?? new Date()).getTime();
  const done = { copied: 0, closed: 0 };
  await ensureTenantsTable(query);
  await ready(query);

  // Closed first, so a card that was just answered never stands beside its answer longer than one look. A run that waits again
  // waits with another question.
  const open = (await query(
    `SELECT a.message_id, bool_or(r.status IS DISTINCT FROM 'waiting_input') AS over FROM sticks_relayed_asks a LEFT JOIN runs r ON r.id = a.run_id
      WHERE a.state = 'open' AND a.copy_run <> '' AND (r.status IS DISTINCT FROM 'waiting_input' OR r."updatedAt" > a.created_at) GROUP BY 1`,
    [],
  )) as Array<{ message_id: string; over: boolean }>;
  for (const a of open) if (a.over || !openBlock(await deps.blocksOf(a.message_id))) done.closed += await closeCopies(deps, a.message_id);

  await handedPass(deps, now, done);
  await seniorPass(deps, now, done);
  return done;
}

/** What the platform owner's companies ask them, in their senior chief of staff's chat. */
async function seniorPass(deps: RelayDeps, now: number, done: { copied: number }): Promise<void> {
  const { query } = deps;
  const senior = await seniorChiefOfOwner(query, deps.env);
  if (!senior) return;
  const owner = ((deps.env ?? process.env).HUB_ADMIN_EMAIL ?? "").trim().toLowerCase();
  const waits = (await query(
    `SELECT r.id AS run, r."userId" AS "userId", r.trigger, t.org_id AS org
       FROM runs r JOIN sticks_tenants t ON t.space_id = r."spaceId"
      WHERE r.status = 'waiting_input' AND NOT t.platform AND r."updatedAt" > $2
        AND lower(r."userId") = CASE WHEN t.legacy THEN $1 ELSE lower(t.user_prefix) || '/' || $1 END`,
    [owner, new Date(now - RELAY_MAX_AGE_MS)],
  )) as Array<{ run: string; userId: string; trigger: string; org: string }>;
  const names = new Map<string, string>();
  for (const userId of new Set(waits.map((w) => w.userId))) {
    for (const row of await deps.waiting(userId)) {
      if (done.copied >= MAX_PER_LOOK) return;
      const w = waits.find((x) => x.run === row.run);
      if (!w || row.block.relayed === true) continue;
      const [stick] = await teamOf(query, w.org, row.waiting.stick.id);
      if (!stick) continue;
      const asked = Date.parse(row.waiting.asked_at);
      if (["user", "call_end"].includes(w.trigger) && now - asked < RELAY_WATCHED_MS) continue;
      if (await standsAt(query, row.waiting.message, "senior")) continue;
      // Of a Stick under the chief only what the owner asked the senior one for; the rest stays with its own business.
      if (!isBusinessChief(stick) && !(await seniorAsked(query, await handedOn(deps, row.run)))) continue;
      if (!(await own(query, w.org, userId))) continue;
      if (!names.has(w.org)) names.set(w.org, (await deps.businessName(w.org).catch(() => "")) || "your company");
      if (await copyTo(deps, "senior", row, w.org, userId, senior, relayOf(row, names.get(w.org)!), RELAY_TASK)) done.copied++;
    }
  }
}

/** Whether this run is a copy: only a press answers it (patch 0160, pressOnlyCards). */
export async function isRelayed(query: SqlQuery, runId: string): Promise<boolean> {
  await ready(query);
  return ((await query(`SELECT 1 FROM sticks_relayed_asks WHERE copy_run = $1`, [runId])) as unknown[]).length > 0;
}

/** Whether a copy of this question is open somewhere, so that its answer closes that one too. */
export async function hasCopies(query: SqlQuery, messageId: string): Promise<boolean> {
  await ready(query);
  return ((await query(`SELECT 1 FROM sticks_relayed_asks WHERE message_id = $1 AND state = 'open'`, [messageId])) as unknown[]).length > 0;
}

/** A pick between choices also takes the person's own words on its card ("Something else" in the app). */
const ownWords = (row: WaitingRow, said: string): string | undefined => {
  const options = answerCard(row).options;
  return said && row.block.approvalEffectId === undefined && options.length && options.every((o) => /^choice-\d+$/.test(o.id)) ? said : undefined;
};

/** The ask-answer hook (patch 0053): true when the card is a copy. The answer goes to the card it was copied from. */
export async function answerRelayed(deps: RelayDeps, input: AnswerRunInput): Promise<boolean> {
  const { query } = deps;
  await ready(query);
  const [a] = (await query(`SELECT * FROM sticks_relayed_asks WHERE copy_run = $1 AND copy_message = $2`, [input.runId, input.messageId])) as Relayed[];
  if (!a) return false;
  if (a.state !== "open" || a.copy_user !== input.answeredByUserId) return true;
  const row = (await deps.waiting(a.user_id)).find((r) => r.waiting.message === a.message_id);
  const picked = input.answer.trim();
  const answer = row && !STANDING.test(picked) ? (answerValue(row, { option: picked }) ?? ownWords(row, picked)) : undefined;
  // Still open there, but this isn't one of its answers: the card stays as it is.
  if (row && answer === undefined) return true;
  const copies = await takeAll(query, a.message_id, "answered");
  if (!copies.length) return true;
  const close = async (said: string) => {
    for (const c of copies) await deps.closeAsk({ runId: c.copy_run, messageId: c.copy_message, answer: said });
    return true;
  };
  // Answered there a moment ago, or no longer theirs to answer.
  if (!row || answer === undefined) return close(closedWith(await deps.blocksOf(a.message_id)));
  if (a.place === "senior" && !(await own(query, a.org_id, a.user_id))) return close("No longer open");
  let given: boolean;
  try {
    given = await deps.answer({ spaceId: row.space, threadId: row.thread, runId: row.run, messageId: a.message_id, answeredByUserId: a.user_id, answer });
  } catch (error) {
    // It did not go through, so every card stays open and the person can press again.
    await query(`UPDATE sticks_relayed_asks SET state = 'open' WHERE message_id = $1 AND state = 'answered'`, [a.message_id]);
    throw error;
  }
  return close(given ? picked : closedWith(await deps.blocksOf(a.message_id)));
}

export const YES_WENT = (who: string) =>
  `[Note from Sticks] Your owner's yes was taken as the answer to the card of ${who} above it, and the change is being made now by itself. Don't pass it on again. End with one short line: that it is on its way.`;

/**
 * A yes and nothing else, typed in a business's chief of staff's chat with the card as the very last thing above it, so it can't be
 * meant for anything the chief said. Only for a change of a teammate: sending, paying and deleting take a press. Answers whose card it was.
 */
async function typedYes(deps: RelayDeps, r: { runId?: string; userId: string; trigger: string }): Promise<string | undefined> {
  const { query } = deps;
  if (r.trigger !== "user" || !r.runId) return undefined;
  const [above] = (await query(
    `SELECT a.message_id, a.copy_run, a.copy_message, s.id AS said
       FROM runs r JOIN messages s ON s.id = r."sourceMessageId" AND s.role = 'user' AND s."authorUserId" = r."userId"
       JOIN sticks_relayed_asks a ON a.place = 'chief' AND a.state = 'open' AND a.copy_user = r."userId"
        AND a.copy_message = (SELECT p.id FROM messages p WHERE p."threadId" = s."threadId" AND p.seq < s.seq ORDER BY p.seq DESC LIMIT 1)
       JOIN external_effects e ON e."runId" = a.run_id AND e.status = 'intended' AND e.kind = 'set_child_instructions'
      WHERE r.id = $1 AND r."userId" = $2`,
    [r.runId, r.userId],
  )) as Array<{ message_id: string; copy_run: string; copy_message: string; said: string }>;
  if (!above) return undefined;
  const said = (await deps.blocksOf(above.said))?.map((b) => (isMap(b) && b.kind === "text" ? words(b.text) : "?")).join(" ") ?? "";
  if (!plainYes(said)) return undefined;
  const row = (await deps.waiting(r.userId)).find((w) => w.waiting.message === above.message_id);
  if (!row || answerValue(row, { option: "allow" }) !== "allow") return undefined;
  await answerRelayed(deps, { runId: above.copy_run, messageId: above.copy_message, answeredByUserId: r.userId, answer: "allow" } as AnswerRunInput);
  return closedWith(await deps.blocksOf(above.message_id)) === "allow" ? line(row.waiting.stick.name) : undefined;
}

/** For sticksRunNotes (patch 0075): told to a chief of staff while another Stick's card stands in the chat this turn is in. It
 *  reads who waits and for what, not the card. */
export async function relayNote(deps: RelayDeps, r: { runId?: string; botId: string; threadId: string; userId: string; trigger: string }): Promise<string | undefined> {
  const { query } = deps;
  await ready(query);
  const went = await typedYes(deps, r);
  if (went) return YES_WENT(went);
  const copies = (await query(
    `SELECT a.message_id FROM sticks_relayed_asks a JOIN runs c ON c.id = a.copy_run
      WHERE a.place = 'chief' AND a.state = 'open' AND c."botId" = $1 AND c."threadId" = $2 AND a.user_id = $3 ORDER BY a.created_at LIMIT 5`,
    [r.botId, r.threadId, r.userId],
  )) as Array<{ message_id: string }>;
  if (!copies.length) return undefined;
  const ids = new Set(copies.map((c) => c.message_id));
  const names = [...new Set((await deps.waiting(r.userId)).filter((x) => ids.has(x.waiting.message)).map((x) => line(x.waiting.stick.name)))];
  if (!names.length) return undefined;
  return (
    `[Note from Sticks] In this chat stands an open card of ${names.join(" and ")}, for work you passed on. Your owner sees it with its buttons and answers it here; the answer goes back by itself. ` +
    "Only their press counts: you can't say yes for them, and words typed to you answer no card. If they say yes or no to it in words, ask them in one short line to press the button on the card. " +
    "Don't repeat the card, don't send them to another chat for it, and don't hand the work over again while it waits."
  );
}
