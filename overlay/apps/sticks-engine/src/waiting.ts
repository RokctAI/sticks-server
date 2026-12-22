// The page on the website where a person answers a Stick (Ray 2026-12-22, agent queue item 480): GET /internal/waiting
// gives every question that waits for them in full, and POST /internal/waiting/answer sends one answer back. Built by
// Claude Duet, 2026-12-22.
//
// The website knows nothing of the blocks a question is made of: it gets words and options, and names the option or the
// typed words it wants to send. The answer itself is made here, the way the app makes it (agent remote_stick_data.dart
// `answerConfirm`), and goes through upstream's own threads.answer as the person, so every check on an answer still
// holds. A question that needs a password, a card or anything else typed as a secret is only answered in the app.
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type Block, isMap, type Waiting, type WaitingRow, waitingRows, words } from "./home.js";

const MAX_TEXT = 6_000;
const MAX_TYPED = 4_000;

/** What the Stick wants to send or submit, as the app's draft card shows it. */
export type Draft = { kind: string; to: string; subject: string; body: string; reply_to: string; files: string[] };

export type AnswerCard = Waiting & {
  /** The whole question. */
  full: string;
  /** What the Stick wrote above the question in the same message. */
  said: string;
  detail: string;
  draft: Draft | null;
  options: Array<{ id: string; label: string }>;
  /** The person may also answer in their own words. */
  typed: boolean;
  /** Only the app can take this answer. */
  in_app: boolean;
};

const clip = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1).trimEnd()}…` : s);

function draftOf(b: Block): Draft | null {
  const values = isMap(b.outgoingDraft) ? b.outgoingDraft.values : undefined;
  if (isMap(values)) {
    return { kind: words(values.kind), to: words(values.to), subject: words(values.subject), body: clip(words(values.body)), reply_to: words(values.replyTo), files: [] };
  }
  if (b.detailFormat !== "code") return null;
  try {
    const t = (JSON.parse(words(b.detail)) as Block).tender_submit;
    if (!isMap(t)) return null;
    let to = words(t.portal_url);
    try {
      to = new URL(to).host;
    } catch {
      // Not an address: shown as it is.
    }
    return { kind: "tender", to, subject: words(t.tender), body: clip(words(t.summary)), reply_to: "", files: Array.isArray(t.files) ? t.files.map(String) : [] };
  } catch {
    return null;
  }
}

const optionsOf = (b: Block) =>
  ((b.kind === "choice" ? b.options : b.actions) as unknown[] | undefined ?? [])
    .filter(isMap)
    .map((o) => ({ id: words(o.id), label: words(o.label) || words(o.id) }))
    .filter((o) => o.id);

/** The card the website draws. Pure; tested. */
export function answerCard(row: Pick<WaitingRow, "waiting" | "block" | "blocks">): AnswerCard {
  const b = row.block;
  const secret = b.input !== undefined || b.loginFields !== undefined || b.credential !== undefined || b.oneTimeCode !== undefined;
  const options = secret ? [] : optionsOf(b);
  // A question with no buttons is answered in the person's own words, as in the chat.
  const typed = !secret && (b.kind === "choice" || isMap(b.stuck) || options.length === 0);
  const draft = draftOf(b);
  const above = row.blocks.slice(0, row.blocks.indexOf(b)).filter(isMap);
  return {
    ...row.waiting,
    full: clip(words(b.kind === "choice" ? b.question : b.text)),
    said: clip(above.filter((x) => x.kind === "text").map((x) => words(x.text)).filter(Boolean).join("\n\n")),
    detail: draft ? "" : clip(words(b.detail)),
    draft,
    options,
    typed,
    in_app: secret,
  };
}

const REFUSALS = new Set(["deny", "decline"]);

/** What goes to the Stick for this option or these words; undefined when the question does not offer it. Pure; tested. */
export function answerValue(row: Pick<WaitingRow, "waiting" | "block" | "blocks">, given: { option?: unknown; text?: unknown }): string | undefined {
  const card = answerCard(row);
  if (card.in_app) return undefined;
  const text = words(given.text);
  if (text) return card.typed && text.length <= MAX_TYPED ? text : undefined;
  const option = card.options.find((o) => o.id === words(given.option));
  if (!option) return undefined;
  if (row.block.kind === "choice") return option.label;
  const values = isMap(row.block.outgoingDraft) ? row.block.outgoingDraft.values : undefined;
  if (!isMap(values) || REFUSALS.has(option.id)) return option.id;
  // A yes to a draft carries the draft, as the app sends it. The website sends it as the Stick wrote it.
  const body = String(values.body ?? "");
  const to = String(values.to ?? "");
  const outgoingDraft =
    values.kind === "message" ? { kind: "message", to, body }
    : values.kind === "post" ? { kind: "post", ...(words(values.replyTo) ? { replyTo: values.replyTo } : {}), body }
    : { kind: "email", to, subject: String(values.subject ?? ""), body };
  return JSON.stringify({ outgoingDraft });
}

export async function waitingCards(prisma: PrismaClient, userId: string): Promise<{ items: AnswerCard[] }> {
  return { items: (await waitingRows(prisma, userId)).map(answerCard) };
}

export type Answered = { status: 200; body: { answered: true } } | { status: 400 | 409 | 502; body: { error: string; reason?: string } };

/** Sends one answer as the person. 409 when the question no longer waits, 400 when it does not offer that answer. */
export async function answerWaiting(
  rows: WaitingRow[],
  given: { message?: unknown; option?: unknown; text?: unknown },
  send: (space: string, procedure: "threads/answer" | "threads/send", input: Record<string, string>) => Promise<Response>,
): Promise<Answered> {
  const row = rows.find((r) => r.waiting.message === words(given.message));
  if (!row) return { status: 409, body: { error: "not_waiting" } };
  const answer = answerValue(row, given);
  if (answer === undefined) return { status: 400, body: { error: "not_an_answer" } };
  const botId = row.waiting.stick.id;
  // threads.answer takes only an ask with buttons: it refuses a picker (409, home-db.test.ts). A pick, and words for a
  // question with no buttons, go into the chat, which is where upstream takes an answer from too.
  const res = row.block.kind === "ask" && optionsOf(row.block).length
    ? await send(row.space, "threads/answer", { botId, runId: row.run, messageId: row.waiting.message, answer })
    : await send(row.space, "threads/send", { botId, text: answer, clientNonce: randomUUID() });
  if (res.ok) return { status: 200, body: { answered: true } };
  // Answered or stopped a moment ago, in the app for instance.
  if (res.status === 409) return { status: 409, body: { error: "not_waiting", reason: (await res.text().catch(() => "")).slice(0, 300) } };
  // Upstream's own words for why, for the person who answered.
  return { status: 502, body: { error: "not_sent", reason: `${res.status} ${await res.text().catch(() => "")}`.slice(0, 300) } };
}
