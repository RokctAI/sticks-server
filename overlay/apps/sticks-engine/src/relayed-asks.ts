// A card from a company's chief of staff also stands in the chat of its owner's senior chief of staff (Ray 2027-01-01, in his own
// chat: he talks to the senior one, so what waits for him in his companies has to reach him there). Plain code copies the
// question, with the company's and the Stick's name on it, as a card in the senior chief's voice: no model turn, no
// credits. One answer closes it in both places. Built by Claude Duet, 2027-01-02.
//
//   - Only the platform owner has a senior chief of staff, and only their own companies count: where they are the owner,
//     never a customer's business they look after. Checked when the card is copied and again when it is answered.
//   - Only the chief of staff's own cards, never those of the Sticks under it (Ray 2027-01-02: "If I see from any bot it will
//     flood and invites micromanaging"). Theirs stay in their own chats and on the app's Asks page.
//   - Nothing of the company's chat comes along: only the question, as its own card words it.
//   - The answer is given to the card it was copied from, as that person, through the same door as an answer there, so every
//     check on an answer holds. Only a press answers a copy; words typed in the chat go to the senior chief of staff.
//   - Some cards can't be answered from a copy: a password, a typed answer, a picture to look at, an app to connect, a
//     tender. Of a tender nothing is said (Ray 2026-12-23: finds stay with the company's own chief of staff); of the
//     others one line says who waits for what, and where.
import type { AnswerRunInput } from "../../../packages/db/src/threads/thread-ask.ts";
import { type Block, isMap, type WaitingRow, words } from "./home.js";
import { seniorChiefOfOwner } from "./new-business-news.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { ownerName } from "./record-access.js";
import { teamOf } from "./rooms.js";
import type { Lead, PostedAsk } from "./tender-asks.js";
import { ensureTenantsTable } from "./tenants.js";
import { answerCard, answerValue } from "./waiting.js";
import { isBusinessChief } from "./weekly-briefing.js";

export const RELAY_EVERY_MS = 20_000;
/** An older question isn't brought along any more, so the first look doesn't fill the chat. */
export const RELAY_MAX_AGE_MS = 3 * 24 * 60 * 60_000;
/** Who talks with the Stick right now sees the card there. After this long it comes to the senior chief of staff too. */
export const RELAY_WATCHED_MS = 10 * 60_000;
const MAX_PER_LOOK = 10;
const MAX_WORDS = 5_000;
export const RELAY_TASK = "A card from one of the owner's companies (posted without a model turn)";

/** copy_run "" while the card is being written; a line has no run. state: open, answered or closed. */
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

export type RelayDeps = {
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

type Relayed = { message_id: string; run_id: string; org_id: string; user_id: string; copy_run: string; copy_message: string; copy_user: string; state: string };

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

/** What the senior chief of staff shows of this question: a card, one line, or nothing. Pure; tested. */
export function relayOf(row: WaitingRow, business: string): { card: Block } | { note: string } | undefined {
  const b = row.block;
  if (isMap(b.tender) || b.displayOnly === true || b.relayed === true) return undefined;
  const who = `${line(row.waiting.stick.name)} of ${line(business)}`;
  const where = row.team ? `in the team chat ${line(row.team.name)}` : `in the chat with ${line(row.waiting.stick.name)}`;
  const card = answerCard(row);
  const facts = jsonDetail(b);
  const options = card.options.filter((o) => !STANDING.test(o.id));
  const draft = card.draft ? [card.draft.to && `To: ${card.draft.to}`, card.draft.subject && `Subject: ${card.draft.subject}`, card.draft.body].filter(Boolean).join("\n\n") : "";
  // A question may hold the whole email already (ask-words.ts).
  const text = [card.full, card.draft && card.draft.body && card.full.includes(card.draft.body) ? "" : draft || card.detail].filter(Boolean).join("\n\n");
  const onlyThere =
    card.in_app || !options.length || !card.full || text.length > MAX_WORDS || text.endsWith("…") || b.picture !== undefined || b.print !== undefined ||
    (facts !== undefined && !isMap(facts.record_access));
  if (onlyThere) return { note: `${who} waits for you: ${row.waiting.question || "a card"}\n\nThis one is answered ${where}.` };
  const about = `${line(business)}: ${words(b.about) || row.waiting.question}`.slice(0, 240);
  return { card: { kind: "ask", text: `${who} asks: ${text}`, about, relayed: true, status: "pending", actions: options } };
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

/** One look: copies what is new, and closes the copies of what was answered at its own place. Answers how many of each. */
export async function relayPass(deps: RelayDeps): Promise<{ copied: number; closed: number }> {
  const { query } = deps;
  const now = (deps.now?.() ?? new Date()).getTime();
  const done = { copied: 0, closed: 0 };
  await ensureTenantsTable(query);
  await ensureTable(query, RELAYED_ASKS_TABLE_SQL);
  const senior = await seniorChiefOfOwner(query, deps.env);
  if (!senior) return done;
  const owner = ((deps.env ?? process.env).HUB_ADMIN_EMAIL ?? "").trim().toLowerCase();

  // Closed first, so a card that was just answered never stands beside its answer longer than one look.
  const open = (await query(
    `SELECT a.* FROM sticks_relayed_asks a LEFT JOIN runs r ON r.id = a.run_id
      WHERE a.state = 'open' AND a.copy_run <> '' AND r.status IS DISTINCT FROM 'waiting_input'`,
    [],
  )) as Relayed[];
  for (const a of open) {
    if (!(await take(query, a.message_id, "closed"))) continue;
    await deps.closeAsk({ runId: a.copy_run, messageId: a.copy_message, answer: closedWith(await deps.blocksOf(a.message_id)) });
    done.closed++;
  }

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
      if (done.copied >= MAX_PER_LOOK) return done;
      const w = waits.find((x) => x.run === row.run);
      if (!w) continue;
      const [stick] = await teamOf(query, w.org, row.waiting.stick.id);
      if (!stick || !isBusinessChief(stick)) continue;
      const asked = Date.parse(row.waiting.asked_at);
      if (["user", "call_end"].includes(w.trigger) && now - asked < RELAY_WATCHED_MS) continue;
      if (((await query(`SELECT 1 FROM sticks_relayed_asks WHERE message_id = $1`, [row.waiting.message])) as unknown[]).length) continue;
      if (!(await own(query, w.org, userId))) continue;
      if (!names.has(w.org)) names.set(w.org, (await deps.businessName(w.org).catch(() => "")) || "your company");
      const relay = relayOf(row, names.get(w.org)!);
      // Kept before it is written, so it can't come twice; taken out again when it could not be written.
      const mine = (await query(
        `INSERT INTO sticks_relayed_asks (message_id, run_id, org_id, user_id, copy_user, state) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING 1`,
        [row.waiting.message, row.run, w.org, userId, senior.userId, relay && "card" in relay ? "open" : "closed"],
      )) as unknown[];
      if (!mine.length || !relay) continue;
      try {
        if ("note" in relay) await deps.postNote(senior, relay.note);
        else {
          const posted = await deps.postCard(senior, [relay.card], RELAY_TASK);
          if (!posted) throw new Error("the senior chief of staff has no chat");
          await query(`UPDATE sticks_relayed_asks SET copy_run = $2, copy_message = $3 WHERE message_id = $1`, [row.waiting.message, posted.runId, posted.messageId]);
        }
        done.copied++;
      } catch (error) {
        await query(`DELETE FROM sticks_relayed_asks WHERE message_id = $1 AND copy_run = ''`, [row.waiting.message]);
        throw error;
      }
    }
  }
  return done;
}

const take = async (query: SqlQuery, message: string, state: "answered" | "closed"): Promise<boolean> =>
  ((await query(`UPDATE sticks_relayed_asks SET state = $2 WHERE message_id = $1 AND state = 'open' RETURNING 1`, [message, state])) as unknown[]).length > 0;

/** Whether this run is a copy: only a press answers it (patch 0160, pressOnlyCards). */
export async function isRelayed(query: SqlQuery, runId: string): Promise<boolean> {
  await ensureTable(query, RELAYED_ASKS_TABLE_SQL);
  return ((await query(`SELECT 1 FROM sticks_relayed_asks WHERE copy_run = $1`, [runId])) as unknown[]).length > 0;
}

/** A pick between choices also takes the person's own words on its card ("Something else" in the app). */
const ownWords = (row: WaitingRow, said: string): string | undefined => {
  const options = answerCard(row).options;
  return said && row.block.approvalEffectId === undefined && options.length && options.every((o) => /^choice-\d+$/.test(o.id)) ? said : undefined;
};

/** The ask-answer hook (patch 0053): true when the card is a copy. The answer goes to the card it was copied from. */
export async function answerRelayed(deps: RelayDeps, input: AnswerRunInput): Promise<boolean> {
  const { query } = deps;
  await ensureTable(query, RELAYED_ASKS_TABLE_SQL);
  const [a] = (await query(`SELECT * FROM sticks_relayed_asks WHERE copy_run = $1 AND copy_message = $2`, [input.runId, input.messageId])) as Relayed[];
  if (!a) return false;
  if (a.state !== "open" || a.copy_user !== input.answeredByUserId) return true;
  const row = (await deps.waiting(a.user_id)).find((r) => r.waiting.message === a.message_id);
  const picked = input.answer.trim();
  const answer = row && !STANDING.test(picked) ? (answerValue(row, { option: picked }) ?? ownWords(row, picked)) : undefined;
  // Still open there, but this isn't one of its answers: the card stays as it is.
  if (row && answer === undefined) return true;
  if (!(await take(query, a.message_id, "answered"))) return true;
  const close = (said: string) => deps.closeAsk({ runId: input.runId, messageId: input.messageId, answer: said });
  // Answered there a moment ago, or no longer theirs to answer.
  if (!row || answer === undefined) return close(closedWith(await deps.blocksOf(a.message_id))).then(() => true);
  if (!(await own(query, a.org_id, a.user_id))) return close("No longer open").then(() => true);
  let given: boolean;
  try {
    given = await deps.answer({ spaceId: row.space, threadId: row.thread, runId: row.run, messageId: a.message_id, answeredByUserId: a.user_id, answer });
  } catch (error) {
    // It did not go through, so both cards stay open and the person can press again.
    await query(`UPDATE sticks_relayed_asks SET state = 'open' WHERE message_id = $1`, [a.message_id]);
    throw error;
  }
  await close(given ? picked : closedWith(await deps.blocksOf(a.message_id)));
  return true;
}
