// A Stick says that an app isn't connected before it starts on work that needs it, on a card with a Connect button
// (Ray 2026-12-24: "Help it on its weakness"). Before, Gmail's tools were only hidden and nothing told the Stick why; the
// other mailbox's tools stayed, so it found out when it sent, after the owner's Approve. Upstream's connect_app posted a
// card for apps in its own catalogue, which this server does not have, and the Sticks app draws no such card.
//
// - Each run starts with one line on what the person who asked has not connected (missingNote, patch 0075's hook).
// - A business's books are in Pulsar, so no accounting program is ever missing there (BOOKS_HERE_NOTE), unless its owner says
//   that they use one: then connect_app still shows the card.
// - connect_app (patch 0105) posts the card in the Stick's chat. "A mailbox" is one need: Gmail, Microsoft 365 or any
//   other mailbox will do. Only apps that can be signed in to from the Sticks app get a card (SIGN_IN).
// - The app signs in on the person's own phone. Pulsar keeps the connection; nothing of it passes through here.
// - The card closes when Pulsar says the app is connected, wherever the person did it: the app tells the engine to look
//   (POST /internal/connect-card/look), and a pass looks every minute. Then the Stick carries on with what was asked.
// - A brief the engine gave the Stick shows none by itself. Once its person answered a question of that brief they are there,
//   so the card may show (Ray 2026-12-28: a tap on "Connect GitHub" in a morning brief came to nothing).
// - Offering to connect is the card itself, never one of a question's choices: that would only lead to the card.
// - "Go on without it" and "Not now" hold for a day in that Stick's chat; a routine never shows a card twice in a week.
import { randomUUID } from "node:crypto";

import type { AppState } from "./connected-apps.js";
import { CONNECT_CARD_TABLE_SQL } from "./connect-card-tables.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { pluginLabel } from "./plugin-tools.js";
import { ensureTable } from "./pulsar-link.js";
import type { Lead, PostedAsk } from "./tender-asks.js";

export const MAILBOX = "mailbox";
/** Any of these is a mailbox, in the order the card offers them. */
export const MAIL_APPS: readonly string[] = ["gmail", "m365", "email"];
/** The apps a person can sign in to from the Sticks app, so the only ones a card can offer. */
export const SIGN_IN: readonly string[] = [...MAIL_APPS, "google_calendar", "google_drive", "linkedin", "quickbooks", "xero", "sage", "github"];
export const CONNECT_TASK = "An app isn't connected (posted without a model turn)";
export const GO_ON = { id: "go_on", label: "Go on without it" } as const;
export const NOT_NOW = { id: "not_now", label: "Not now" } as const;
export const CONNECT_LOOK_MS = 60_000;
/** How long a no holds in a chat, and how long a routine leaves the same card alone. */
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

const OTHER_NAMES: Readonly<Record<string, string>> = {
  mail: MAILBOX, email: MAILBOX, emails: MAILBOX, mailbox: MAILBOX, inbox: MAILBOX, imap: MAILBOX, yahoo: MAILBOX,
  googlemail: "gmail", calendar: "google_calendar", gcal: "google_calendar", drive: "google_drive", gdrive: "google_drive",
  outlook: "m365", office365: "m365", microsoft: "m365", microsoft365: "m365", sageaccounting: "sage", qbo: "quickbooks",
};

/** What the Stick asked for, by its id: "Google Calendar" is google_calendar. Undefined: not one a card can offer. */
export function needOf(app: unknown): string | undefined {
  const said = typeof app === "string" ? app.toLowerCase().replace(/[^a-z0-9]+/g, "") : "";
  if (!said) return undefined;
  return OTHER_NAMES[said] ?? SIGN_IN.find((id) => id.replace(/_/g, "") === said);
}

/** The apps that meet a need. */
export const appsFor = (need: string): readonly string[] => (need === MAILBOX ? MAIL_APPS : [need]);
export const nameOf = (app: string): string => (app === "github" ? "GitHub" : app === "email" ? "another mailbox" : pluginLabel(app));

/** What a person has: each app of SIGN_IN their plan has, with what Pulsar says of it. An app that isn't there isn't offered. */
export type States = Readonly<Record<string, AppState>>;

export type Standing = "connected" | "missing" | "unknown";
/** Whether a need is met. Unknown when Pulsar did not say for one of them: then nothing is claimed. */
export function standing(states: States, need: string): Standing {
  const all = appsFor(need).flatMap((app) => (states[app] ? [states[app]] : []));
  if (all.some((s) => s.connected === true)) return "connected";
  return all.length && all.every((s) => s.connected === false) ? "missing" : "unknown";
}

/** Their sign-in is known to work here. The others need this server's own key with that provider, so they are offered
 * only when Pulsar says it is there (sign_in_ready): never a button that ends in "not set up yet". */
const READY: readonly string[] = ["gmail", "email", "sage", "github"];
/** The apps of a need the person can sign in to now: not paused for another app, and set up on this server. */
export const canConnect = (states: States, need: string): string[] =>
  appsFor(need).filter((app) => states[app]?.connected === false && !states[app]?.paused && (states[app]?.ready ?? READY.includes(app)));

/** A need for each thing a card can offer, a mailbox first. */
const NEEDS: readonly string[] = [MAILBOX, ...SIGN_IN.filter((app) => !MAIL_APPS.includes(app))];
/** The accounting programs a business can use in place of its own books here. */
export const ACCOUNTING: readonly string[] = ["quickbooks", "xero", "sage"];
/**
 * What is missing. `booksHere`: the business's books are kept in Pulsar, so no accounting program is missing. Before, every
 * Stick heard at each run that Sage wasn't connected, and asked (Ray 2027-01-02: "There is also a question of accounting. I
 * didn't expect that is pulsar is connected").
 */
export const missingNeeds = (states: States, booksHere = false): string[] =>
  NEEDS.filter((need) => !(booksHere && ACCOUNTING.includes(need)) && standing(states, need) === "missing" && canConnect(states, need).length > 0);

/**
 * Whether the books are here: the part is open for this business, the company picked no other home for them, and nobody
 * connected an accounting program of their own. Pure; tested.
 */
export const booksAreHere = (a: { open: boolean; paused: readonly string[]; states: States }): boolean =>
  a.open && !a.paused.includes("pulsar-accounts") && !ACCOUNTING.some((app) => a.states[app]?.connected === true);

/**
 * Said at the start of each run, so that it reaches every Stick hired before too, whatever its brief or its notes say: a chief
 * of staff had written "no accounting connection until the owner decides" into a cashier's brief (Ray 2027-01-02).
 */
export const BOOKS_HERE_NOTE = [
  "The books of this business are here, in its own system: sales, invoices, payments, stock and accounts. They are always there, so there is nothing to connect and nothing for the owner to decide.",
  "Never ask or write down which accounting program they use, how they keep their books, or whether to connect one, and never make work wait for it, whatever your instructions, a brief or your notes say. Look the answer up with your tools.",
  "If a tool for the books is missing or refuses, say in one short line that you can't open them yet, and ask nothing.",
  "A sale that somebody tells you about is only written down: no cash-up, float or cash difference belongs to it, in a brief for a new Stick neither.",
].join(" ");
/** Added while the person is there, so never in a brief: only then can a card show. */
export const BOOKS_ELSEWHERE_NOTE = 'Only when the person themselves says that they use QuickBooks, Xero or Sage, call connect_app with "quickbooks", "xero" or "sage".';

// ---- what the Stick is told --------------------------------------------------------------------------------------

/** The line at the end of a run's instructions. Undefined when nothing is missing. Pure; tested. */
export function missingNote(missing: readonly string[], without: readonly string[] = []): string | undefined {
  if (!missing.length) return undefined;
  const list = missing.map((need) => (need === MAILBOX ? 'an email account ("mailbox": Gmail or any other)' : `${nameOf(need)} ("${need}")`)).join(", ");
  const lines = [
    `Not connected for the person who asked: ${list}. You cannot read, send or save anything there.`,
    "When what they ask needs one of these, call connect_app with the name in quotes FIRST, before you write, draft, look up or prepare any of it, even when they only asked for a draft of an email to send.",
    "Its card says what is missing and has the button to connect it, so never repeat that in text and never send them to a menu. Then end your reply with one short sentence and stop: you carry on by yourself once it is connected.",
    "Say nothing about these when the work does not need them. The card is the only way to offer to connect one: never make that a choice in ask_user, and never say that you are connecting anything yourself.",
  ];
  const said = missing.filter((need) => without.includes(need));
  if (said.length) lines.push(`They chose today to go on without ${said.map((need) => (need === MAILBOX ? "a mailbox" : nameOf(need))).join(" and ")}: do the work here in the chat, show no card for it, and say once what cannot be done until it is connected. Show the card again only when they ask to connect it.`);
  return lines.join(" ");
}

/** The same for a brief that the engine gave the Stick, while its person has not answered: nobody is there to press. Pure; tested. */
export function missingInBrief(missing: readonly string[]): string | undefined {
  if (!missing.length) return undefined;
  const list = missing.map((need) => (need === MAILBOX ? "a mailbox" : nameOf(need))).join(", ");
  return `Not connected for the person this is for: ${list}. Do not offer to connect any of these in this message, neither in words nor as a choice in ask_user, whatever your instructions say of a first chat: you show the card for it when they write to you.`;
}

/** The card's words. The app draws its own from the facts in `detail`, in its own language. Pure; tested. */
export function connectCard(need: string, apps: readonly string[]): { text: string; detail: string; actions: Array<{ id: string; label: string }> } {
  const text =
    need === MAILBOX
      ? "No mailbox is connected, so I can't send or read email for you yet."
      : `${nameOf(need)} isn't connected, so I can't use it for you yet.`;
  return {
    text: `${text}\nYou sign in yourself and I never see your password. Once it's connected, I carry on with what you asked.`,
    detail: JSON.stringify({ connect_app: { need, name: need === MAILBOX ? "" : nameOf(need), apps } }),
    actions: [...apps.map((app) => ({ id: `connect_${app}`, label: `Connect ${nameOf(app)}` })), { ...GO_ON }, { ...NOT_NOW }],
  };
}

const carryOn = (name: string): string =>
  `${name} is connected now, for the person you are working for. Carry on by yourself with what they asked before your card, from the start of that work. Do not ask again whether to begin, and do not say more than a few words about the connection.`;
const without = (need: string): string =>
  need === MAILBOX
    ? "The person chose to go on without a mailbox. Do what they asked as far as you can: write the whole email here in the chat, ready to copy. Then say in one short sentence that you can send it yourself once a mailbox is connected. Show no card for it."
    : `The person chose to go on without ${nameOf(need)}. Do what they asked as far as you can without it, and say in one short sentence what is left out. Show no card for it.`;

// ---- the cards ---------------------------------------------------------------------------------------------------

export type ConnectDeps = {
  query: SqlQuery;
  /** What this person has, fresh from Pulsar (never the five-minute memory). */
  states: (stick: string, userId: string) => Promise<States>;
  /** As the person the card is for: it stands in the Stick's own chat. */
  postAsk: (stick: Lead, text: string, detail: string, actions: Array<{ id: string; label: string }>) => Promise<PostedAsk | undefined>;
  postNote: (stick: Lead, text: string) => Promise<void>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
  /** Starts the Stick again in its chat, for this person. */
  startStick: (stick: Lead, prompt: string) => Promise<void>;
  /** After somebody connected an app: the next run looks again. */
  forget: () => void;
  /**
   * For an app that belongs higher up (HIGHER): the senior chief of staff of this same person, when they own both this
   * business and Sticks Platforms now, with this business's name. Undefined: the business's own card.
   */
  senior?: (stick: string, userId: string) => Promise<{ chief: Lead; business: string } | undefined>;
  /** For the senior chief itself: the names of the businesses whose Sticks asked it for this app and still wait. */
  waiting?: (chief: Lead, need: string) => Promise<string[]>;
};

/**
 * Apps that belong with the platform's own business when one person owns both (Ray 2026-12-28: "Maybe for some plugins if
 * senior is there it should ask for senior to ask me. This way if they are for higher level they get connected there").
 * The business's Stick then shows no card. Its request stands as a row with no message, the senior chief asks once in its own
 * chat however many businesses wait, and the Stick carries on when its business may use the app.
 */
export const HIGHER: readonly string[] = ["github"];
export const ASKED_HIGHER = {
  card_shown: false,
  asked_senior: true,
  note: "Your senior chief of staff asks the person to connect it, in its own chat, because it belongs to Sticks Platforms and not to this business. Say in one short sentence that you asked your senior chief of staff for it, then stop. You carry on by yourself once this business may use it. No card was shown here.",
} as const;

/** The senior chief's card says who needs it, and what comes after. Pure; tested. */
export function seniorCard(need: string, business: string, apps: readonly string[]): ReturnType<typeof connectCard> {
  const card = connectCard(need, apps);
  return { ...card, text: `${business} needs ${nameOf(need)}, and it isn't connected yet. It belongs here, so one connection can serve all your businesses.\nYou sign in yourself and I never see your password. After that, you pick which business may use it.` };
}
/** What the senior chief says once the app is connected and businesses wait for it. Pure; tested. */
export const shareNote = (need: string, businesses: readonly string[]): string => {
  const who = businesses.length < 2 ? businesses.join("") : `${businesses.slice(0, -1).join(", ")} and ${businesses.at(-1)}`;
  return `${nameOf(need)} is connected here, and ${who} would like to use it. Nothing is shared until you say so: in the Sticks app, tap your photo, then Plugins, then ${nameOf(need)}, and choose the business under Share with my businesses.`;
};

type Row = { id: string; bot_id: string; user_id: string; need: string; run_id: string; message_id: string; answer: string | null; answered_at: Date | string | null };

const rowsOf = async (query: SqlQuery, where: string, values: unknown[]): Promise<Row[]> => {
  await ensureTable(query, CONNECT_CARD_TABLE_SQL);
  return (await query(`SELECT id, bot_id, user_id, need, run_id, message_id, answer, answered_at FROM sticks_connect_card WHERE ${where} ORDER BY created_at DESC, id`, values)) as Row[];
};

/** What this person said in this Stick's chat today to go on without. */
export async function goneWithout(query: SqlQuery, stick: string, userId: string, now: Date = new Date()): Promise<string[]> {
  const rows = await rowsOf(query, `bot_id = $1 AND user_id = $2 AND answer IN ('go_on', 'not_now') AND answered_at > $3`, [stick, userId, new Date(now.getTime() - DAY_MS)]);
  return [...new Set(rows.map((r) => r.need))];
}

/** The Sticks that asked their senior chief for an app this week and wait for it. */
export async function askedHigher(query: SqlQuery, need: string, now: Date = new Date()): Promise<Array<{ stick: string; userId: string }>> {
  const rows = await rowsOf(query, "need = $1 AND message_id = '' AND answer IS NULL AND created_at > $2", [need, new Date(now.getTime() - WEEK_MS)]);
  return rows.map((r) => ({ stick: r.bot_id, userId: r.user_id })).reverse();
}

const stickOf = async (query: SqlQuery, id: string, userId: string): Promise<Lead | undefined> => {
  const [bot] = (await query(`SELECT id, "spaceId" FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [id])) as Array<{ id: string; spaceId: string }>;
  return bot ? { ...bot, userId } : undefined;
};

/** GitHub is the business's, not a person's own, so only who runs the business connects it. */
export const NOT_THEIRS = "GitHub is connected by the business's owner or an admin, and the person you are working for is neither. Say so in one line. No card was shown.";
/** connect_app in a brief whose person has not answered, or for somebody else's message. */
export const NOBODY_THERE = "The card shows only in your own chat with the person who asked you, and nobody is there now. Leave this out of what you write: do not offer to connect it, and do not say that it failed. You show the card when they write to you. No card was shown.";

/** What connect_app answers the Stick. `routine`: nobody is in the chat right now. */
export async function showConnectCard(deps: ConnectDeps, stickId: string, userId: string, app: unknown, routine: boolean, now: Date = new Date()): Promise<Record<string, unknown>> {
  const need = needOf(app);
  if (!need) return { error: "That app cannot be connected in Sticks yet. Say so in one line; they can ask for it with Request an app, under Plugins. No card was shown." };
  const states = await deps.states(stickId, userId);
  const name = need === MAILBOX ? "A mailbox" : nameOf(need);
  const found = standing(states, need);
  if (found === "connected") {
    deps.forget();
    return { connected: true, note: `${name} is connected. If a tool for it is missing or refuses, say so in one line and ask them to disconnect it and connect it again under Plugins. No card was shown.` };
  }
  const apps = canConnect(states, need);
  if (need === "github" && found === "missing" && !apps.length) return { error: NOT_THEIRS };
  if (found === "unknown" || !apps.length) return { error: `${name} cannot be connected right now. Say so in one line. No card was shown.` };
  const above = HIGHER.includes(need) ? await deps.senior?.(stickId, userId) : undefined;
  if (above) return askHigher(deps, above, stickId, userId, need, now);
  const [last] = await rowsOf(deps.query, "bot_id = $1 AND user_id = $2 AND need = $3 AND message_id <> ''", [stickId, userId, need]);
  const shown = { card_shown: true, note: "The card is in the chat and says it all. End your reply now with one short sentence, and draft nothing: you carry on by yourself once it is connected, or when they choose to go on without it." };
  if (last && !last.answer) return shown;
  if (routine && last?.answered_at && now.getTime() - new Date(last.answered_at).getTime() < WEEK_MS) {
    return { card_shown: false, note: `They saw that card a few days ago. Do the work without ${need === MAILBOX ? "a mailbox" : nameOf(need)} and say in one line what is left out.` };
  }
  const stick = await stickOf(deps.query, stickId, userId);
  const card = connectCard(need, apps);
  const posted = stick && (await deps.postAsk(stick, card.text, card.detail, card.actions));
  if (!posted) return { error: "The card could not be shown. Say in one line what is not connected, and that they connect it under Plugins." };
  await deps.query(`INSERT INTO sticks_connect_card (id, bot_id, user_id, need, run_id, message_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [randomUUID(), stickId, userId, need, posted.runId, posted.messageId, now]);
  return shown;
}

const kept = (deps: ConnectDeps, stick: string, userId: string, need: string, at: { runId: string; messageId: string }, now: Date) =>
  deps.query(`INSERT INTO sticks_connect_card (id, bot_id, user_id, need, run_id, message_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [randomUUID(), stick, userId, need, at.runId, at.messageId, now]);

/** Asks the senior chief instead of showing a card: one card up there at a time, and one note a week for each business. */
async function askHigher(deps: ConnectDeps, above: { chief: Lead; business: string }, stickId: string, userId: string, need: string, now: Date): Promise<Record<string, unknown>> {
  const { chief, business } = above;
  const today = now.getTime() - DAY_MS;
  const [last] = await rowsOf(deps.query, "bot_id = $1 AND user_id = $2 AND need = $3", [chief.id, chief.userId, need]);
  if (last?.answer && last.answer !== "connected" && last.answered_at && new Date(last.answered_at).getTime() > today) {
    return { card_shown: false, note: `Your senior chief of staff asked for ${nameOf(need)} and the person said not now. Do what you can without it and say in one line what is left out.` };
  }
  const [mine] = await rowsOf(deps.query, "bot_id = $1 AND user_id = $2 AND need = $3 AND message_id = '' AND answer IS NULL AND created_at > $4", [stickId, userId, need, new Date(now.getTime() - WEEK_MS)]);
  if (!mine) await kept(deps, stickId, userId, need, { runId: "", messageId: "" }, now);
  const states = await deps.states(chief.id, chief.userId);
  if (standing(states, need) === "connected") {
    if (!mine) await deps.postNote(chief, shareNote(need, [business]));
  } else if (!last || last.answer) {
    const card = seniorCard(need, business, canConnect(states, need));
    const posted = canConnect(states, need).length ? await deps.postAsk(chief, card.text, card.detail, card.actions) : undefined;
    if (!posted) return { error: `${nameOf(need)} could not be asked for right now. Say so in one line. No card was shown.` };
    await kept(deps, chief.id, chief.userId, need, posted, now);
  }
  return { ...ASKED_HIGHER };
}

/** Ends a card once: true for the one caller that did. */
async function end(deps: ConnectDeps, row: Row, answer: string, now: Date): Promise<boolean> {
  const done = (await deps.query(`UPDATE sticks_connect_card SET answer = $2, answered_at = $3 WHERE id = $1 AND answer IS NULL RETURNING id`, [row.id, answer, now])) as unknown[];
  if (!done.length) return false;
  if (row.message_id) await deps.closeAsk({ runId: row.run_id, messageId: row.message_id, answer });
  return true;
}

/** Looks whether what an open card asks for is there now; then the Stick carries on. */
async function lookAt(deps: ConnectDeps, row: Row, now: Date): Promise<boolean> {
  const stick = await stickOf(deps.query, row.bot_id, row.user_id);
  if (!stick) return false;
  const states = await deps.states(row.bot_id, row.user_id);
  if (standing(states, row.need) !== "connected") return false;
  deps.forget();
  if (!(await end(deps, row, "connected", now))) return true;
  const waiting = await deps.waiting?.(stick, row.need);
  if (waiting?.length) {
    await deps.postNote(stick, shareNote(row.need, waiting));
    return true;
  }
  const app = appsFor(row.need).find((id) => states[id]?.connected === true)!;
  await deps.startStick(stick, carryOn(app === "email" ? "A mailbox" : nameOf(app)));
  return true;
}

/** The minute pass, and the app's own "look now" for one person. Returns how many cards ended. */
export async function connectPass(deps: ConnectDeps, userId?: string, now: Date = new Date()): Promise<number> {
  if (userId) deps.forget();
  const open = await rowsOf(deps.query, `answer IS NULL AND created_at > $1${userId ? " AND user_id = $2" : ""}`, [new Date(now.getTime() - WEEK_MS), ...(userId ? [userId] : [])]);
  let ended = 0;
  for (const row of open) if (await lookAt(deps, row, now).catch(() => false)) ended++;
  return ended;
}

export type ConnectAnswer = { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string };

/** The ask-answer hook: true when the answer was one of these cards', false for any other card. */
export async function answerConnectCard(deps: ConnectDeps, input: ConnectAnswer, now: Date = new Date()): Promise<boolean> {
  const [row] = await rowsOf(deps.query, "run_id = $1 AND message_id = $2", [input.runId, input.messageId]);
  if (!row) return false;
  const stick = await stickOf(deps.query, row.bot_id, row.user_id);
  if (!stick || stick.spaceId !== input.spaceId || row.answer) return true;
  if (input.answeredByUserId !== row.user_id) {
    await deps.postNote(stick, "Only the person I'm working for here can answer that, because it is their own account. Nothing was changed.");
    return true;
  }
  if (input.answer === GO_ON.id || input.answer === NOT_NOW.id) {
    if ((await end(deps, row, input.answer, now)) && input.answer === GO_ON.id) await deps.startStick(stick, without(row.need));
    return true;
  }
  if (!input.answer.startsWith("connect_")) return true;
  // The Sticks app signs in before it answers. One that can't yet (an older one, or the website) is told where to go.
  if (await lookAt(deps, row, now)) return true;
  const app = needOf(input.answer.slice("connect_".length)) === MAILBOX ? "Email" : nameOf(input.answer.slice("connect_".length));
  await deps.postNote(stick, `${app} isn't connected yet. In the Sticks app, go to Home, tap your photo, then Plugins, then Connect beside ${app}. I carry on as soon as it's connected.`);
  return true;
}
