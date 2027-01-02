// Pulsar wakes a Stick (agent queue item 492). Something happened that needs one letter to a customer: a customer didn't
// come, or an invoice is still unpaid after the last reminder. Pulsar (core pulsar/stick_wakes.py) sees it and asks here
// for a Stick to write the letter; the owner reads it on a card and says yes or no.
//
//   1. POST /internal/wakes {site, wake, try, job, title, task}. The Stick whose job it is gets one run with that task:
//      {status: "woken", stick}. The same wake and try again starts nothing and names the same Stick. {status: "later"}
//      when nobody can start now, {status: "nobody"} when the business has no Stick for it; Pulsar asks again itself.
//   2. The Stick calls hand_in_draft (patch 0092). Pulsar takes a draft only from the Stick that was woken, checks the
//      words, adds how to pay and the business's name, picks the address and gives back the whole letter.
//   3. Plain code, not the Stick, puts that letter on a card in the Stick's chat. It waits until it is answered, unlike an
//      approval inside a run, which ends after half an hour.
//   4. The owner's answer goes to Pulsar in their name, with the letter as they left it on the card. Pulsar decides who the owner is, reads the record again and sends.
//
// A Stick never sends the letter: the tool only hands it in, and no tool answers the card.
import { ClientError } from "../../../packages/core/src/primitives/client-error.ts";
import type { SqlQuery } from "./plugin-draft-store.js";
import type { DutyState } from "./duty.js";
import { effectiveKind } from "./hiring.js";
import { LESSON_HOST_SPAWN_PREFIX } from "./lesson-host.js";
import { OWNER_PA_SPAWN_PREFIX } from "./owner-pa.js";
import { isSignUpStandIn } from "./record-access.js";
import { jobTitle, roleForTitle } from "./stick-training.js";
import { cleanOutgoing } from "./swear-filter.js";
import type { DraftedEmail } from "./tender-ask-store.js";
import type { Lead, PostedAsk } from "./tender-asks.js";
import { WAKE_CARDS_TABLE_SQL, WAKES_TABLE_SQL } from "./wakes-tables.js";

export const WAKES_PATH = "/internal/wakes";
export const DRAFTS_PLUGIN = "drafts";
export const DRAFTS_PATH = "/internal/drafts/hand-in";
export const LETTER_ACTIONS = [
  // The apps' and the website's Email card send the draft back for every answer but "deny" (upstream's own approval ids).
  { id: "allow", label: "Send" },
  { id: "deny", label: "Don't send" },
] as const;
export const LETTER_TASK = "Letter to a customer (posted without a model turn)";

// ---- who writes it --------------------------------------------------------------------------------

/** Pulsar's jobs: the roles (roles/*.md) that do it, and the kind of record the letter is about. */
export const WAKE_JOBS: Readonly<Record<string, { roles: readonly string[]; doctype: string }>> = {
  diary: { roles: ["Company User"], doctype: "Appointment" },
  books: { roles: ["Accounts User", "Accounts Manager"], doctype: "Sales Invoice" },
  sales: { roles: ["Sales User", "Sales Manager", "Sales Master Manager", "Seller", "Shop Manager", "Cashier"], doctype: "Quotation" },
};

export type WakeStick = {
  id: string;
  spaceId: string;
  userId: string;
  spawnKey: string | null;
  description: string | null;
  parentBotId: string | null;
  parent?: { spawnKey: string | null; description: string | null };
  /** Assigned to a person, whose work comes from that person. */
  assigned: boolean;
};

/**
 * The Sticks to ask in order: `suited` hold the job, `cover` stand in when nobody does (the chief of staff, else the
 * business's first Stick). The platform's own Sticks (onboarding, boards, lesson hosts, market watch) are never asked;
 * the owner's PA keeps the diary. `team` is oldest first. Pure; tested.
 */
export function sticksForJob(job: string, team: WakeStick[]): { suited: WakeStick[]; cover: WakeStick[] } {
  const roles = WAKE_JOBS[job]?.roles ?? [];
  const isPa = (s: WakeStick) => (s.spawnKey ?? "").startsWith(OWNER_PA_SPAWN_PREFIX);
  const open = team.filter((s) => {
    const key = s.spawnKey ?? "";
    return !s.assigned && !key.startsWith(LESSON_HOST_SPAWN_PREFIX) && (!key.startsWith("sticks-") || isPa(s));
  });
  const chief = (s: WakeStick) => effectiveKind(s, s.parent) === "chief";
  const suited = open.filter((s) => !chief(s) && ((job === "diary" && isPa(s)) || roles.includes(roleForTitle(jobTitle(s.description)) ?? "")));
  const chiefs = open.filter(chief);
  return { suited, cover: chiefs.length ? chiefs : open.slice(0, 1) };
}

/**
 * The business's Sticks that work for one of its owners: only an owner can say yes, and a card shows in that person's app.
 * A business that signed up has its Sticks under the sign-up's stand-in; those are the business's own, so they count too.
 */
async function teamOf(deps: WakeDeps, org: string): Promise<WakeStick[]> {
  const assigned = new Set(
    ((await deps.query(`SELECT bot_id FROM sticks_assignments`, []).catch(() => [])) as Array<{ bot_id: string }>).map((r) => r.bot_id),
  );
  const rows = (await deps.query(
    `SELECT b.id, b."spaceId", b."userId", b."spawnKey", b.description, b."parentBotId", p."spawnKey" AS "parentKey", p.description AS "parentDescription"
       FROM bots b JOIN spaces s ON s.id = b."spaceId" LEFT JOIN bots p ON p.id = b."parentBotId"
      WHERE s."organizationId" = $1 AND b."archivedAt" IS NULL ORDER BY b."createdAt" ASC, b.id ASC`,
    [org],
  )) as Array<Omit<WakeStick, "assigned" | "parent"> & { parentKey: string | null; parentDescription: string | null }>;
  const owners = new Map<string, boolean>();
  for (const userId of new Set(rows.map((r) => r.userId))) owners.set(userId, isSignUpStandIn(userId) || (await deps.isOwner(org, userId)));
  return rows
    .filter((r) => owners.get(r.userId))
    .map(({ parentKey, parentDescription, ...r }) => ({
      ...r,
      ...(r.parentBotId ? { parent: { spawnKey: parentKey, description: parentDescription } } : {}),
      assigned: assigned.has(r.id),
    }));
}

// ---- waking ---------------------------------------------------------------------------------------

export type WakeDeps = {
  query: SqlQuery;
  /** Whether this person owns this business. */
  isOwner: (org: string, userId: string) => Promise<boolean>;
  /** Whether nothing may start for this business now: an update, a move, or Claude is down. */
  held: (org: string) => boolean;
  duty: (stick: string) => Promise<DutyState>;
  /** Whether the Stick has its Pulsar account; without one it could not hand anything in. */
  hasAccount: (stick: string) => Promise<boolean>;
  /** Whether the owner lets this Stick see this kind of record (record-access.ts); left out where that is switched off. */
  maySee?: (stick: string, doctype: string) => Promise<boolean>;
  startStick: (stick: Lead, prompt: string) => Promise<void>;
};

export type Wake = { wake: string; try: number; job: string; title: string; task: string };
export type WakeAnswer = { status: "woken"; stick: string } | { status: "later" } | { status: "nobody" };

const MAX_TITLE = 200;
const MAX_TASK = 6_000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,139}$/;

/** Pulsar's wake, checked; undefined when it is not one. Pure; tested. */
export function readWake(body: Record<string, unknown>): Wake | undefined {
  const { wake, job, title, task } = body;
  const attempt = body.try;
  if (typeof wake !== "string" || !NAME.test(wake)) return undefined;
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1 || attempt > 100) return undefined;
  if (typeof job !== "string" || !Object.hasOwn(WAKE_JOBS, job)) return undefined;
  if (typeof title !== "string" || !title.trim() || title.length > MAX_TITLE) return undefined;
  if (typeof task !== "string" || !task.trim() || task.length > MAX_TASK) return undefined;
  return { wake, try: attempt, job, title: title.trim(), task: task.trim() };
}

/** The Stick's whole task. Pure; tested. */
export function wakePrompt(w: Wake): string {
  return [
    `${w.title}. The business's own system noticed this and asks you for one letter to a customer.`,
    w.task,
    `When the letter is ready, call hand_in_draft once with wake "${w.wake}", the subject and the message. Your owner then ` +
      "reads it on a card and says yes or no, so don't ask them yourself and don't send it any other way. If no letter should " +
      "go, call hand_in_draft with that wake and only no_letter: why, in one sentence.",
    "Then end with one short line to your owner, without repeating the letter: it stands on the card.",
  ].join("\n\n");
}

async function pick(deps: WakeDeps, org: string, job: string): Promise<WakeStick | "later" | "nobody"> {
  const { suited, cover } = sticksForJob(job, await teamOf(deps, org));
  if (!suited.length && !cover.length) return "nobody";
  for (const group of [suited, cover]) {
    let resting = false;
    for (const s of group) {
      if (!(await deps.hasAccount(s.id))) continue;
      if (deps.maySee && !(await deps.maySee(s.id, WAKE_JOBS[job]!.doctype))) continue;
      const now = await deps.duty(s.id);
      if (now.on_duty) return s;
      // Outside its hours it is back tomorrow, so its own work waits for it. One sent off duty is covered for.
      if (now.state === "resting") resting = true;
    }
    if (resting) return "later";
  }
  return "later";
}

const ensured = new WeakSet<SqlQuery>();
async function ensureTables(query: SqlQuery): Promise<void> {
  if (ensured.has(query)) return;
  await query(WAKES_TABLE_SQL, []);
  await query(WAKE_CARDS_TABLE_SQL, []);
  // Pulsar lets go of a wake long before this.
  await query(`DELETE FROM sticks_wakes WHERE created_at < now() - interval '120 days'`, []);
  await query(`DELETE FROM sticks_wake_cards WHERE answer IS NOT NULL AND created_at < now() - interval '120 days'`, []);
  ensured.add(query);
}

/** Starts the Stick whose job it is, once for each wake and try. */
export async function wakeStick(deps: WakeDeps, org: string, w: Wake): Promise<WakeAnswer> {
  const { query } = deps;
  await ensureTables(query);
  const before = (await query(`SELECT bot_id FROM sticks_wakes WHERE org_id = $1 AND wake = $2 AND try = $3`, [org, w.wake, w.try])) as Array<{ bot_id: string }>;
  if (before[0]) return { status: "woken", stick: before[0].bot_id };
  if (deps.held(org)) return { status: "later" };
  const stick = await pick(deps, org, w.job);
  if (typeof stick === "string") return { status: stick };
  // Noted before it starts, so two calls at once never start two runs.
  const mine = (await query(
    `INSERT INTO sticks_wakes (org_id, wake, try, bot_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING bot_id`,
    [org, w.wake, w.try, stick.id],
  )) as unknown[];
  if (!mine.length) return wakeStick(deps, org, w);
  try {
    await deps.startStick({ id: stick.id, spaceId: stick.spaceId, userId: stick.userId }, wakePrompt(w));
  } catch (error) {
    await query(`DELETE FROM sticks_wakes WHERE org_id = $1 AND wake = $2 AND try = $3`, [org, w.wake, w.try]);
    throw error;
  }
  return { status: "woken", stick: stick.id };
}

// ---- the draft --------------------------------------------------------------------------------------

export function draftsPluginDocument(engineUrl: string): unknown {
  const text = (description: string) => ({ type: "string", description });
  return {
    openapi: "3.0.3",
    info: { title: "Drafts for the owner", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [DRAFTS_PATH]: {
        post: {
          operationId: "hand_in_draft",
          summary: "Hand in the letter a task asked you for; the owner reads it on a card and says yes or no.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["wake"],
                  properties: {
                    wake: text("The task's wake, as the task gives it"),
                    subject: text("The letter's whole subject"),
                    message: text("The letter's whole text, without a signature"),
                    no_letter: text("Only when no letter should go: why, in one sentence"),
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Handed in" } },
        },
      },
    },
  };
}

/** One command as this Stick, for the person named; undefined while it has no account. */
export type WakeGateway = (stick: string, requestedBy: string | undefined) => Promise<((cmd: string, payload: Record<string, unknown>) => Promise<unknown>) | undefined>;

export type CardDeps = {
  query: SqlQuery;
  gateway: WakeGateway;
  postAsk: (stick: Lead, question: string, letter: DraftedEmail) => Promise<PostedAsk | undefined>;
  postNote: (stick: Lead, text: string) => Promise<void>;
  closeAsk: (a: { runId: string; messageId: string; answer: string; email?: DraftedEmail }) => Promise<void>;
  /** The name the business's Pulsar knows this person by; undefined when they are not in it. */
  personName: (stick: string, userId: string) => Promise<string | undefined>;
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const saidBy = (answer: unknown): string => {
  const m = answer && typeof answer === "object" ? (answer as { message?: unknown }).message : answer;
  return typeof m === "string" && m.trim() ? m.trim() : "The business's system did not answer. Try again in a minute.";
};

/**
 * What a card's answer says: no, yes, or yes to the letter as the person left it on the card (the Email card sends the
 * whole draft back). Undefined for anything else. Pure; tested.
 */
export function readAnswer(answer: string): { yes: boolean; letter?: DraftedEmail } | undefined {
  if (answer === LETTER_ACTIONS[1].id) return { yes: false };
  if (answer === LETTER_ACTIONS[0].id) return { yes: true };
  if (!answer.startsWith("{")) return undefined;
  try {
    const v = (JSON.parse(answer) as { outgoingDraft?: Record<string, unknown> }).outgoingDraft;
    if (v?.kind !== "email" || typeof v.to !== "string" || typeof v.subject !== "string" || typeof v.body !== "string") return undefined;
    return { yes: true, letter: { to: v.to, subject: v.subject, body: v.body } };
  } catch {
    return undefined;
  }
}

export type HandInReply = { status: 200 | 400 | 403 | 404 | 503; body: Record<string, unknown> };

/** One command; undefined when Pulsar cannot be reached. */
const asked = (call: (cmd: string, payload: Record<string, unknown>) => Promise<unknown>, cmd: string, payload: Record<string, unknown>) =>
  call(cmd, payload).catch(() => undefined);

/** hand_in_draft: the Stick's letter goes to Pulsar, and comes back whole on a card for the owner. */
export async function handInDraft(deps: CardDeps, stickId: string, body: Record<string, unknown>): Promise<HandInReply> {
  const { query } = deps;
  const wake = str(body.wake).trim();
  if (!wake) return { status: 400, body: { error: "Pass the wake from your task. Nothing was handed in." } };
  const why = str(body.no_letter).trim();
  const words = cleanOutgoing({ subject: str(body.subject).trim(), message: str(body.message).trim() }, ["subject", "message"]);
  if (!why && (!words.subject || !words.message)) return { status: 400, body: { error: "Pass the whole subject and message. Nothing was handed in." } };
  if (why && (words.subject || words.message)) return { status: 400, body: { error: "Pass the letter or no_letter, not both. Nothing was handed in." } };
  const bot = ((await query(`SELECT id, "spaceId", "userId" FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [stickId])) as Lead[])[0];
  if (!bot) return { status: 404, body: { error: "This Stick is not here any more." } };
  const call = await deps.gateway(stickId, undefined);
  if (!call) return { status: 503, body: { error: "This Stick has no Pulsar account yet. Nothing was handed in." } };
  await ensureTables(query);
  if (why) {
    const left = await asked(call, "api.wakes.leave", { wake, why });
    if ((left as { left?: unknown } | null | undefined)?.left !== true) return { status: 400, body: { error: saidBy(left) } };
    await closeOlder(deps, stickId, wake);
    return { status: 200, body: { handed_in: false, note: "Noted: no letter goes out for this." } };
  }
  const letter = (await asked(call, "api.wakes.hand_in", { wake, ...words })) as Record<string, unknown> | null | undefined;
  if (!letter || typeof letter !== "object" || ["question", "to", "subject", "message", "words"].some((k) => !str(letter[k]))) {
    return { status: 400, body: { error: saidBy(letter) } };
  }
  // The letter before this one is not the business's draft any more, so its card goes first.
  await closeOlder(deps, stickId, wake);
  const ask = await deps.postAsk({ id: bot.id, spaceId: bot.spaceId, userId: bot.userId }, str(letter.question), {
    to: str(letter.to), subject: str(letter.subject), body: str(letter.message),
  });
  if (!ask) return { status: 503, body: { error: "The card could not be shown. Hand it in again in a minute." } };
  // The letter itself is only in the chat, where words are kept encrypted; here is the mark that Pulsar knows it by.
  await query(`INSERT INTO sticks_wake_cards (run_id, message_id, bot_id, wake, words) VALUES ($1, $2, $3, $4, $5)`, [ask.runId, ask.messageId, stickId, wake, str(letter.words)]);
  return { status: 200, body: { handed_in: true, note: "Your owner now reads it on a card in this chat. Nothing goes out before their yes, and you do nothing more for it." } };
}

async function closeOlder(deps: CardDeps, stick: string, wake: string): Promise<void> {
  const rows = (await deps.query(
    `UPDATE sticks_wake_cards SET answer = 'replaced' WHERE bot_id = $1 AND wake = $2 AND answer IS NULL RETURNING run_id, message_id`,
    [stick, wake],
  )) as Array<{ run_id: string; message_id: string }>;
  for (const r of rows) await deps.closeAsk({ runId: r.run_id, messageId: r.message_id, answer: "replaced" });
}

// ---- the owner's answer --------------------------------------------------------------------------------

export type LetterAnswer = { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string };

/**
 * The ask-answer hook: true when the answer was for one of these cards. Pulsar says whether the person is the owner and
 * whether the letter goes. When it cannot be asked, or the person is not the owner, the card stays open. A yes that sent
 * nothing is refused, because the apps keep an "Email sent" card for every yes that went through.
 */
export async function answerLetter(deps: CardDeps, input: LetterAnswer): Promise<boolean> {
  const { query } = deps;
  await ensureTables(query);
  const card = ((await query(
    `SELECT c.bot_id, c.wake, c.words, c.answer, b."spaceId" AS space_id, b."userId" AS user_id
       FROM sticks_wake_cards c JOIN bots b ON b.id = c.bot_id WHERE c.run_id = $1 AND c.message_id = $2`,
    [input.runId, input.messageId],
  )) as Array<{ bot_id: string; wake: string; words: string; answer: string | null; space_id: string; user_id: string }>)[0];
  if (!card) return false;
  if (card.answer || card.space_id !== input.spaceId) return true;
  const said = readAnswer(input.answer);
  if (!said) return true;
  const answer = LETTER_ACTIONS[said.yes ? 0 : 1].id;
  const stick: Lead = { id: card.bot_id, spaceId: card.space_id, userId: card.user_id };
  const person = await deps.personName(card.bot_id, input.answeredByUserId);
  if (!person) {
    await deps.postNote(stick, "Only the owner of the business can answer this. Nothing was sent.");
    throw new ClientError("FORBIDDEN", "Only the owner of the business can answer this.");
  }
  // Taken once: a second tap finds it answered.
  const taken = (await query(`UPDATE sticks_wake_cards SET answer = $3 WHERE run_id = $1 AND message_id = $2 AND answer IS NULL RETURNING 1`, [
    input.runId, input.messageId, answer,
  ])) as unknown[];
  if (!taken.length) return true;
  const call = await deps.gateway(card.bot_id, person);
  const out = call ? await asked(call, "api.wakes.answer", {
    wake: card.wake, yes: said.yes ? 1 : 0, words: card.words,
    ...(said.letter ? { to: said.letter.to, subject: said.letter.subject, message: said.letter.body } : {}),
  }) : undefined;
  const { sent, why } = (out && typeof out === "object" ? out : {}) as { sent?: unknown; why?: unknown };
  if (typeof sent !== "boolean") {
    await query(`UPDATE sticks_wake_cards SET answer = NULL WHERE run_id = $1 AND message_id = $2`, [input.runId, input.messageId]);
    await deps.postNote(stick, `${saidBy(out)} The question is still open.`);
    throw new ClientError("SERVICE_UNAVAILABLE", saidBy(out));
  }
  await deps.closeAsk({ runId: input.runId, messageId: input.messageId, answer, ...(sent && said.letter ? { email: said.letter } : {}) });
  await deps.postNote(
    stick,
    sent ? "Thank you. It goes to the customer by email, in the business's name."
    : said.yes ? `Nothing was sent. ${str(why)}`.trim()
    : "Okay, nothing was sent.",
  );
  if (said.yes && !sent) throw new ClientError("CONFLICT", `Nothing was sent. ${str(why)}`.trim());
  return true;
}
