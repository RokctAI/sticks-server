// "I'm stuck" card (queue item 62, from item 14). When the small-model harness gives up on a step (Pulsar refused the
// same call past the model profile's fix-it tries, or kept saving a write differently), the engine itself posts a
// card in that chat, with no model turn: what the Stick tried, where it stopped and what it needs. Before, the Stick
// was only told to say so, and a small model often answered a dead end with a vague line. The card says it the same
// way every time, and its buttons let the person answer in one tap:
// - up to three values Pulsar offered (closest first, then allowed), each a "Use <value>" button;
// - "Leave it", which closes the card and starts nothing;
// - a typed answer, for the Sticks app (older apps show the buttons only).
// An answer starts the Stick again in the same chat with what the person picked or wrote (one turn), and the step's
// fix-it tries start over. One open card per Stick, chat and step: a Stick that keeps trying gets no second card.
// The model is told the card is up, so it ends its turn with one short line instead of repeating it.
import type { PulsarValidation } from "./harness.js";
import type { SqlQuery } from "./plugin-draft-store.js";

/** A card stays the open one for its step this long; after that a new give-up may post a fresh card. */
export const STUCK_CARD_WINDOW_MINUTES = 30;
export const STUCK_TASK = "Stuck card (posted without a model turn)";
export const LEAVE_ACTION = { id: "leave", label: "Leave it" } as const;
const MAX_OPTIONS = 3;
const MAX_OPTION_CHARS = 80;

export const STUCK_CARDS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_stuck_cards (
  run_id text NOT NULL,
  message_id text NOT NULL,
  bot_id text NOT NULL,
  thread_id text NOT NULL,
  space_id text NOT NULL,
  user_id text NOT NULL,
  tool text NOT NULL,
  step text NOT NULL,
  field text NOT NULL DEFAULT '',
  options jsonb NOT NULL DEFAULT '[]'::jsonb,
  answer text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, message_id)
)`;

/** The step the harness gave up on, as the Pulsar proxy saw it. */
export type StuckStep = {
  /** find, get, create, update or submit (pulsar-plugin-docs.ts OPS). */
  op: string;
  /** The record type, e.g. "Sales Invoice"; may be empty. */
  doctype: string;
  /** The record's name for get, update and submit. */
  name?: string;
  tries: number;
  /** refused: Pulsar refused the input every time. saved_differently: the write saved, but not as sent. */
  why: "refused" | "saved_differently";
  validation?: PulsarValidation;
  mismatches?: { field: string; sent: unknown; saved: unknown }[];
};

export type StuckBlock = {
  kind: "ask";
  text: string;
  detail: string;
  stuck: { tried: string; stopped: string; needs: string; options: string[] };
  status: "pending";
  actions: { id: string; label: string }[];
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const show = (v: unknown) => clip(typeof v === "string" ? v : JSON.stringify(v) ?? "nothing", 60);

/** The step in plain words, for "I tried to ...". */
export function stepWords(s: Pick<StuckStep, "op" | "doctype" | "name">): string {
  const what = s.doctype.trim() || "record";
  const named = s.name?.trim() ? `${what} ${s.name.trim()}` : `the ${what}`;
  switch (s.op) {
    case "create":
      return `save a new ${what}`;
    case "update":
      return `change ${named}`;
    case "submit":
      return `submit ${named}`;
    case "find":
      return s.doctype.trim() ? `look up ${what} records` : "look up records";
    case "get":
      return `open ${named}`;
    default:
      return `${s.op || "use"} ${named}`;
  }
}

/** Up to three values the person can pick: Pulsar's closest first, then its allowed list. Plain text values only. */
export function stuckOptions(v: PulsarValidation | undefined): string[] {
  const out: string[] = [];
  for (const x of [...(v?.closest ?? []), ...(v?.allowed ?? [])]) {
    if (typeof x !== "string" && typeof x !== "number") continue;
    const s = String(x).trim();
    if (!s || s.length > MAX_OPTION_CHARS || out.includes(s)) continue;
    out.push(s);
    if (out.length === MAX_OPTIONS) break;
  }
  return out;
}

/** The card: one headline, then what was tried, where it stopped and what is needed. */
export function stuckCard(s: StuckStep): StuckBlock {
  const step = stepWords(s);
  const times = s.tries === 1 ? "once" : s.tries === 2 ? "twice" : `${s.tries} times`;
  const tried = clip(`I tried to ${step} ${times}.`, 400);
  let stopped: string;
  let needs: string;
  let options: string[] = [];
  if (s.why === "saved_differently") {
    const diffs = (s.mismatches ?? []).slice(0, 3).map((m) => `${m.field} (I sent ${show(m.sent)}, it kept ${show(m.saved)})`);
    const fields = (s.mismatches ?? []).map((m) => m.field).slice(0, 3).join(", ");
    stopped = `It saved, but Pulsar kept different values: ${diffs.join("; ") || "it could not confirm what was saved"}.`;
    needs = fields ? `Please check the record and tell me the right ${fields}, or leave it.` : "Please check the record and tell me what is wrong, or leave it.";
  } else {
    const v = s.validation;
    const said = (v?.fix ?? v?.message ?? "").trim() || "the input was not valid";
    const field = (v?.field ?? "").trim();
    options = stuckOptions(v);
    stopped = `Pulsar refused it each time: ${said.replace(/[.\s]+$/, "")}.`;
    needs = options.length
      ? `Which ${field || "value"} should I use? Pick one, or tell me another.`
      : field
        ? `Please tell me the right ${field} to use, or leave it.`
        : "Please tell me what to change, or leave it.";
  }
  stopped = clip(stopped, 600);
  needs = clip(needs, 400);
  return {
    kind: "ask",
    text: clip(`I'm stuck: I couldn't ${step}`, 200),
    // Older apps show only text and detail, so the detail carries the whole card.
    detail: `${tried}\n${stopped}\n${needs}`,
    stuck: { tried, stopped, needs, options },
    status: "pending",
    actions: [...options.map((o, i) => ({ id: `use_${i}`, label: clip(`Use ${o}`, 90) })), { ...LEAVE_ACTION }],
  };
}

/** What the Stick hears when the card is up: no repeat, one short line. */
export const STUCK_CARD_TELL =
  "A card telling the person what you tried, where you stopped and what you need is in the chat now. Stop trying this step. Do not repeat the card: end your turn with one short line, and wait for their answer.";

/** The chat the step ran in, with whose it is. */
export type StuckChat = { threadId: string; botId: string; spaceId: string; userId: string };

export type StuckCardDeps = {
  query: SqlQuery;
  /** The chat by id, if it is this Stick's; undefined otherwise. */
  chat: (stick: string, threadId: string) => Promise<StuckChat | undefined>;
  /** Writes the card in the chat as a waiting ask. */
  postAsk: (chat: StuckChat, block: StuckBlock) => Promise<{ runId: string; messageId: string } | undefined>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
  /** Starts the Stick again in that chat with a prompt (one turn). */
  startStick: (chat: StuckChat, prompt: string) => Promise<void>;
  /** The step's fix-it tries start over once the person answered. */
  clearTries: (stick: string, threadId: string, tool: string) => void;
};

/**
 * Posts the card for a step the harness gave up on, unless one is already open for this Stick, chat and step.
 * Returns true when a card is (already) in the chat, so the caller tells the model; false when none could be posted.
 */
export async function raiseStuckCard(deps: StuckCardDeps, stick: string, threadId: string, tool: string, step: StuckStep): Promise<boolean> {
  if (!threadId) return false;
  await deps.query(STUCK_CARDS_TABLE_SQL, []);
  const open = (await deps.query(
    `SELECT 1 FROM sticks_stuck_cards WHERE bot_id = $1 AND thread_id = $2 AND tool = $3 AND answer IS NULL
       AND created_at > now() - ($4 || ' minutes')::interval LIMIT 1`,
    [stick, threadId, tool, String(STUCK_CARD_WINDOW_MINUTES)],
  )) as unknown[];
  if (open.length) return true;
  const chat = await deps.chat(stick, threadId);
  if (!chat) return false;
  const block = stuckCard(step);
  const posted = await deps.postAsk(chat, block);
  if (!posted) return false;
  await deps.query(
    `INSERT INTO sticks_stuck_cards (run_id, message_id, bot_id, thread_id, space_id, user_id, tool, step, field, options)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING`,
    [posted.runId, posted.messageId, stick, threadId, chat.spaceId, chat.userId, tool, stepWords(step), step.validation?.field ?? "", JSON.stringify(block.stuck.options)],
  );
  return true;
}

export type StuckAnswerInput = { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string };

/** The prompt that starts the Stick again with the person's answer. */
export function answerPrompt(step: string, field: string, picked: string | undefined, typed: string | undefined): string {
  if (picked !== undefined) {
    return `You were stuck trying to ${step}. The person picked "${picked}"${field ? ` for ${field}` : ""} on your card. Try that step again with it and finish what they asked.`;
  }
  return `You were stuck trying to ${step}. The person answered your card: "${clip(typed ?? "", 1000)}". Try that step again as they say and finish what they asked.`;
}

/**
 * Takes the answer to a stuck card (an askAnswerHooks hook). Returns false for any other card. Only the chat's own
 * person may answer, once; anyone else's answer is taken and ignored.
 */
export async function answerStuckCard(deps: StuckCardDeps, input: StuckAnswerInput): Promise<boolean> {
  await deps.query(STUCK_CARDS_TABLE_SQL, []);
  const rows = (await deps.query(
    `SELECT bot_id, thread_id, space_id, user_id, tool, step, field, options, answer FROM sticks_stuck_cards WHERE run_id = $1 AND message_id = $2`,
    [input.runId, input.messageId],
  )) as Array<{ bot_id: string; thread_id: string; space_id: string; user_id: string; tool: string; step: string; field: string; options: unknown; answer: string | null }>;
  const card = rows[0];
  if (!card) return false;
  if (card.answer || card.space_id !== input.spaceId || card.user_id !== input.answeredByUserId) return true;
  const raw = input.answer.trim();
  if (!raw) return true;
  const options = Array.isArray(card.options) ? (card.options as unknown[]).map(String) : [];
  const use = /^use_(\d)$/.exec(raw);
  const picked = use ? options[Number(use[1])] : undefined;
  if (use && picked === undefined) return true;
  const leave = raw === LEAVE_ACTION.id;
  const shown = leave ? "Left it" : picked !== undefined ? `Use ${picked}` : clip(raw, 200);
  const claimed = (await deps.query(`UPDATE sticks_stuck_cards SET answer = $3 WHERE run_id = $1 AND message_id = $2 AND answer IS NULL RETURNING 1`, [
    input.runId,
    input.messageId,
    shown,
  ])) as unknown[];
  if (!claimed.length) return true;
  await deps.closeAsk({ runId: input.runId, messageId: input.messageId, answer: shown });
  if (leave) return true;
  deps.clearTries(card.bot_id, card.thread_id, card.tool);
  const chat = { threadId: card.thread_id, botId: card.bot_id, spaceId: card.space_id, userId: card.user_id };
  await deps.startStick(chat, answerPrompt(card.step, card.field, picked, picked === undefined ? raw : undefined));
  return true;
}
