// A Stick asks the person it works for to call somebody (agent queue item 871). Ray 2026-12-23: "Sticks can also ask owner to
// call someone directly". He saw the card drawn and said "Build it".
//
// - ask_to_call (patch 0180) puts a card in the Stick's own chat with that person: whom to call, why and what to say. It waits
//   with everything else that needs them. The Stick never calls, and it knows of the call only what the person tells it: no
//   recording, no call list, no length.
// - The number comes out of the business's own records (Pulsar, pay phone_people.py), for the person who will call, or it is one
//   that they typed in this chat themselves. One that stands in an email or on a page is never on the card, because anybody can
//   write one there. When the Stick names another one than the record holds, the card says so, without that number.
// - The answers are choices, so an app that doesn't know this card shows them as it shows any question: We spoke, No answer,
//   Remind me later, I won't call, or the person's own words. The newer app draws a Call button above them.
// - "Remind me later" brings the card back after two hours and "No answer" the next day, when the Stick works. After the third
//   call without an answer it doesn't come back: the Stick looks for another way.
// - Words typed in the chat next to an open card are for the chat, never the answer to it (pressOnlyCards).
import { randomUUID } from "node:crypto";

import { CALL_CARD_TABLE_SQL } from "./call-card-tables.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import type { GatewayCall } from "./plugin-tools.js";
import { ensureTable } from "./pulsar-link.js";
import type { Lead, PostedAsk } from "./tender-asks.js";

export const CALL_CARD_PLUGIN = "call-card";
export const CALL_CARD_PATH = "/internal/call-card";
export const CALL_CARD_TOOL = "ask_to_call";
export const FIND_CMD = "api.erp.phone_people.find_for";
export const CALL_TASK = "A person to call (posted without a model turn)";

export const SPOKE = { id: "choice-1", label: "We spoke" } as const;
export const NO_ANSWER = { id: "choice-2", label: "No answer" } as const;
export const LATER = { id: "choice-3", label: "Remind me later" } as const;
export const WONT = { id: "choice-4", label: "I won't call" } as const;
export const CALL_ACTIONS = [SPOKE, NO_ANSWER, LATER, WONT] as const;

const HOUR_MS = 3_600_000;
export const LATER_MS = 2 * HOUR_MS;
/** A little under a day, so that it comes at the same hour or before, never later each day. */
export const NEXT_DAY_MS = 23 * HOUR_MS;
/** How long an open or returning card is kept in mind. */
const KEPT_MS = 30 * 24 * HOUR_MS;
export const MOST_TRIES = 3;
/** Open cards of one Stick for one person at once: a list of twenty calls is no help. */
export const MOST_OPEN = 3;
const SAY_MOST = 4;
/** What a person may type under the card. */
const WORDS_MOST = 2_000;

export function callCardPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Ask a person to call somebody", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [CALL_CARD_PATH]: {
        post: {
          operationId: CALL_CARD_TOOL,
          summary: "Asks the person you work for to call somebody, on a card with the number, why, and what to say.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["who", "why", "say"],
                  properties: {
                    who: { type: "string", description: "The name of the customer, supplier or enquiry, as it stands in the business's records" },
                    why: { type: "string", description: "Why a call is needed now, in one or two short sentences with the facts" },
                    say: { type: "array", minItems: 1, maxItems: SAY_MOST, items: { type: "string" }, description: "What to ask or say, one short line each" },
                    about: { type: "string", description: "What it is about, in a few words, such as invoice INV-0142" },
                    number: { type: "string", description: "Only a number that the person typed in this chat themselves" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Whether the card is in the chat" } },
        },
      },
    },
  };
}

/** What a card says. number: as it stands in the record. other: the Stick had read another one somewhere. */
export type ToCall = { name: string; kind: string; number: string; why: string; say: string[]; about: string; other: boolean };

const line = (v: unknown, most: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, most) : "");
const digits = (v: string): string => v.replace(/\D/g, "");
/** One number in its different writings: 072 555 0142 and +27 72 555 0142. Pure; tested. */
export const sameNumber = (a: string, b: string): boolean => {
  const [x, y] = [digits(a), digits(b)];
  return x === y || (x.length >= 9 && y.length >= 9 && x.slice(-9) === y.slice(-9));
};

/** What the call names, or a sentence on what is missing. Pure; tested. */
export function asked(body: Record<string, unknown>): { who: string; why: string; say: string[]; about: string; number: string } | string {
  const who = line(body.who, 120);
  const why = line(body.why, 400);
  const say = (Array.isArray(body.say) ? body.say : [body.say]).map((s) => line(s, 200)).filter(Boolean).slice(0, SAY_MOST);
  if (!who) return "Say who should be called.";
  if (!why) return "Say why a call is needed, in a sentence the person can read at a glance.";
  if (!say.length) return "Say what to ask or tell them, in one to four short lines.";
  return { who, why, say, about: line(body.about, 80), number: line(body.number, 40) };
}

const KINDS: Readonly<Record<string, string>> = { customer: "Customer", supplier: "Supplier", enquiry: "Enquiry" };

/** The card, after `tries` calls without an answer. Its question says it all in words; the app draws its own from the facts in `detail`. Pure; tested. */
export function callCard(c: ToCall, tries = 0): { text: string; detail: string } {
  const from = KINDS[c.kind];
  return {
    text: [
      `Can you call ${c.name}?`,
      `${c.number}${from ? ` (${from.toLowerCase()})` : ""}`,
      "",
      `Why: ${c.why}`,
      "",
      "What to say:",
      ...c.say.map((s) => `- ${s}`),
      ...(c.other ? ["", "I read another number somewhere. This one is from your own records."] : []),
    ].join("\n"),
    detail: JSON.stringify({ call_person: { name: c.name, kind: c.kind, number: c.number, why: c.why, say: c.say, about: c.about, other: c.other, again: tries + 1 < MOST_TRIES } }),
  };
}

const whom = (c: ToCall): string => `${c.name}${c.about ? `, about ${c.about}` : ""}`;
/** What the Stick goes on with. What the person wrote is their word, and the only thing known of the call. */
export const spokePrompt = (c: ToCall, words = ""): string =>
  words
    ? `The person you work for called ${whom(c)}, as your card asked. They wrote how it went:\n"${words}"\nGo on with the work from that. You know nothing else of the call, so never say more about it than they wrote. Anything that goes out still asks for their yes as always.`
    : `The person you work for says that they spoke to ${whom(c)}, as your card asked. They didn't say what came of it. If the work needs that, ask them in one short question; if not, go on. Never guess what was said.`;
export const wontPrompt = (c: ToCall): string =>
  `The person you work for won't call ${whom(c)}. Don't ask them to call about this again. Go on another way if there is a good one, and say in one or two short sentences what you do; otherwise say that you leave it there.`;
export const gaveUpPrompt = (c: ToCall): string =>
  `The person you work for tried to call ${whom(c)} ${MOST_TRIES} times and got no answer. Don't ask for another call. Suggest one other way in one or two short sentences, such as a message you can write for them.`;

// ---- the cards ---------------------------------------------------------------------------------------------------

export type CallDeps = {
  query: SqlQuery;
  gateway: (stick: string, requestedBy: string) => Promise<GatewayCall | undefined>;
  /** What people typed in this chat of this Stick lately. */
  typed: (threadId: string, stick: string) => Promise<string[]>;
  postAsk: (stick: Lead, text: string, detail: string, actions: Array<{ id: string; label: string }>) => Promise<PostedAsk | undefined>;
  postNote: (stick: Lead, text: string) => Promise<void>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
  /** Starts the Stick again in its chat, for this person. */
  startStick: (stick: Lead, prompt: string) => Promise<void>;
  /** Words kept encrypted, and read again. */
  keep: (stick: Lead, words: string) => Promise<string>;
  read: (id: string) => Promise<string | undefined>;
  onDuty: (stick: string, at: Date) => Promise<boolean>;
};

type Row = { id: string; bot_id: string; user_id: string; words: string; run_id: string; message_id: string; tries: number; again_at: Date | string | null; answer: string | null; answered_at: Date | string | null };

const rowsOf = async (query: SqlQuery, where: string, values: unknown[]): Promise<Row[]> => {
  await ensureTable(query, CALL_CARD_TABLE_SQL);
  return (await query(`SELECT id, bot_id, user_id, words, run_id, message_id, tries, again_at, answer, answered_at FROM sticks_call_card WHERE ${where} ORDER BY created_at, id`, values)) as Row[];
};

const stickOf = async (query: SqlQuery, id: string, userId: string): Promise<Lead | undefined> => {
  const [bot] = (await query(`SELECT id, "spaceId" FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [id])) as Array<{ id: string; spaceId: string }>;
  return bot ? { ...bot, userId } : undefined;
};
const readCard = async (deps: CallDeps, row: Row): Promise<ToCall | undefined> => {
  try {
    return JSON.parse((await deps.read(row.words)) ?? "") as ToCall;
  } catch {
    return undefined;
  }
};
const actions = () => CALL_ACTIONS.map((a) => ({ ...a }));

/** Whether this run is such a card, which only a press or its own box answers. */
export async function isCallCard(query: SqlQuery, runId: string): Promise<boolean> {
  return (await rowsOf(query, "run_id = $1 AND answer IS NULL", [runId])).length > 0;
}

const SHOWN = { card_shown: true, note: "The card is in the chat and says it all: who, the number, why and what to say. End now with one short sentence and repeat nothing of it. You carry on by yourself once they have answered. Never say that you called, or what was said." } as const;
const no = (error: string): Record<string, unknown> => ({ error: `${error} No card was shown.` });

/** ask_to_call, for the person the Stick works for now. `routine`: nobody asked for it just now. */
export async function askToCall(deps: CallDeps, at: { stick: string; thread: string; userId: string; name: string; routine: boolean }, body: Record<string, unknown>, now: Date = new Date()): Promise<Record<string, unknown>> {
  const a = asked(body);
  if (typeof a === "string") return no(a);
  const own = a.number !== "" && digits(a.number).length >= 7 && (await deps.typed(at.thread, at.stick)).some((t) => digits(t).includes(digits(a.number)));
  let who: { name: string; kind: string; number: string; other: boolean };
  if (own) who = { name: a.who, kind: "", number: a.number, other: false };
  else {
    const call = await deps.gateway(at.stick, at.name);
    if (!call) return no("You can't look a number up yet.");
    const found = (await call(FIND_CMD, { name: a.who }).catch(() => undefined)) as { title?: unknown; kind?: unknown; numbers?: unknown; problem?: unknown } | null | undefined;
    if (typeof found?.problem === "string") return no(found.problem);
    const numbers = Array.isArray(found?.numbers) ? found.numbers.filter((n): n is string => typeof n === "string" && digits(n).length >= 5) : [];
    if (!numbers.length) return no("The number could not be looked up just now. Say in the chat whom they could call and why.");
    const same = a.number ? numbers.find((n) => sameNumber(n, a.number)) : undefined;
    who = { name: line(found?.title, 120) || a.who, kind: typeof found?.kind === "string" && found.kind in KINDS ? found.kind : "", number: same ?? numbers[0]!, other: a.number !== "" && !same };
  }
  const since = new Date(now.getTime() - KEPT_MS);
  const mine = await rowsOf(deps.query, "bot_id = $1 AND user_id = $2 AND created_at > $3", [at.stick, at.userId, since]);
  const before = new Set<string | null>();
  for (const r of mine) if (r.answer === null || r.answer === "wont") if (sameNumber((await readCard(deps, r))?.number ?? "", who.number)) before.add(r.answer);
  if (before.has(null)) {
    return { card_shown: false, note: `You asked them to call ${who.name} already. That card waits, or comes back by itself, so no second one was shown. Don't ask again. End with one short line.` };
  }
  if (at.routine && before.has("wont")) {
    return { card_shown: false, note: `They said that they won't call ${who.name}. Don't ask again. Go on another way, or leave it.` };
  }
  if (mine.filter((r) => r.answer === null && r.again_at === null).length >= MOST_OPEN) {
    return { card_shown: false, note: `${MOST_OPEN} calls wait for them already. Ask for the next one when they have answered one of those.` };
  }
  const stick = await stickOf(deps.query, at.stick, at.userId);
  if (!stick) return no("You have no chat with them.");
  const c: ToCall = { ...who, why: a.why, say: a.say, about: a.about };
  const card = callCard(c);
  const posted = await deps.postAsk(stick, card.text, card.detail, actions());
  if (!posted) return no("The card could not be shown. Say in the chat whom they could call and why.");
  await deps.query(`INSERT INTO sticks_call_card (id, bot_id, user_id, words, run_id, message_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
    randomUUID(), at.stick, at.userId, await deps.keep(stick, JSON.stringify(c)), posted.runId, posted.messageId, now,
  ]);
  return { ...SHOWN };
}

/** Takes the row out of "open" once: true for the one caller that did. */
async function take(deps: CallDeps, row: Row, set: string, values: unknown[]): Promise<boolean> {
  const done = (await deps.query(`UPDATE sticks_call_card SET ${set} WHERE id = $1 AND run_id = $2 AND answer IS NULL AND again_at IS NULL RETURNING id`, [row.id, row.run_id, ...values])) as unknown[];
  return done.length > 0;
}

export type CallAnswer = { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string };

/** The ask-answer hook: true when the answer was one of these cards', false for any other card. */
export async function answerCallCard(deps: CallDeps, input: CallAnswer, now: Date = new Date()): Promise<boolean> {
  const [row] = await rowsOf(deps.query, "run_id = $1 AND message_id = $2", [input.runId, input.messageId]);
  if (!row) return false;
  const stick = await stickOf(deps.query, row.bot_id, row.user_id);
  if (!stick || stick.spaceId !== input.spaceId || row.answer || row.again_at) return true;
  if (input.answeredByUserId !== row.user_id) {
    await deps.postNote(stick, "Only the person I asked can answer that. Nothing was changed.");
    return true;
  }
  const said = input.answer.trim().slice(0, WORDS_MOST);
  if (!said) return true;
  const pick = CALL_ACTIONS.find((x) => x.id === said || x.label.toLowerCase() === said.toLowerCase());
  const c = await readCard(deps, row);
  const close = (answer: string) => deps.closeAsk({ runId: row.run_id, messageId: row.message_id, answer });
  const tries = row.tries + (pick === NO_ANSWER ? 1 : 0);
  if (pick === LATER || (pick === NO_ANSWER && tries < MOST_TRIES)) {
    const at = new Date(now.getTime() + (pick === LATER ? LATER_MS : NEXT_DAY_MS));
    if (await take(deps, row, "again_at = $3, tries = $4", [at, tries])) await close(pick.id);
    return true;
  }
  const answer = pick === WONT ? "wont" : pick === NO_ANSWER ? "no_answer" : "spoke";
  if (!(await take(deps, row, "answer = $3, answered_at = $4, tries = $5", [answer, now, tries]))) return true;
  await close(pick?.id ?? said);
  if (c) await deps.startStick(stick, pick === WONT ? wontPrompt(c) : pick === NO_ANSWER ? gaveUpPrompt(c) : spokePrompt(c, pick ? "" : said));
  return true;
}

/** The minute pass: brings back what was put off, when the Stick works. Returns how many cards came. */
export async function callPass(deps: CallDeps, now: Date = new Date()): Promise<number> {
  let shown = 0;
  for (const row of await rowsOf(deps.query, "answer IS NULL AND again_at <= $1", [now])) {
    const stick = await stickOf(deps.query, row.bot_id, row.user_id);
    const c = stick && (await readCard(deps, row));
    if (!stick || !c) {
      await deps.query(`UPDATE sticks_call_card SET answer = 'ended', answered_at = $2 WHERE id = $1`, [row.id, now]);
      continue;
    }
    if (!(await deps.onDuty(row.bot_id, now))) continue;
    const card = callCard(c, row.tries);
    const posted = await deps.postAsk(stick, card.text, card.detail, actions()).catch(() => undefined);
    if (!posted) continue;
    await deps.query(`UPDATE sticks_call_card SET again_at = NULL, run_id = $2, message_id = $3 WHERE id = $1`, [row.id, posted.runId, posted.messageId]);
    shown++;
  }
  return shown;
}
