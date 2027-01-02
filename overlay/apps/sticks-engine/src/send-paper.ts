// A Stick sends a quote or an invoice as its PDF (Ray 2027-01-01: "Stick always send pdf right?", "Or it just tap send and
// system attach and send?", "I rather not have quote or invoice typed unless chasing balance"). Until then a Stick had no way
// to it: Gmail's and Outlook's tools send plain words, and what it attached from the other mailbox it had made itself.
//   - send_paper names the quote or invoice, nothing more. Pulsar makes the PDF of the one in the books, in the business's
//     own look, and mails it with a few fixed words (pay erp, api.erp.by_hand.send_for). A Stick never makes, picks or sees
//     the file, so it can't be a wrong or an old one.
//   - The person says yes on a card each time, in every approval mode and never as a rule (patch 0158). The card says whom it
//     goes to and for how much, and that a draft becomes final.
//   - A message that writes one out is turned back before its card (writtenOut), so nobody is asked about it. What was
//     mailed already, or is late, may be written about: that is chasing a balance.
import type { GatewayCall } from "./plugin-tools.js";
import { problemOf } from "./pulsar-answer.js";

export const SEND_PAPER_PLUGIN = "send-paper";
export const SEND_PAPER_TOOL = "send_paper";
export const SEND_PAPER_PATH = "/internal/send-paper";
export const SEND_CMD = "api.erp.by_hand.send_for";
export const NOT_SENT_CMD = "api.erp.by_hand.not_sent_yet";
/** Pulsar looks at no more in one go. */
const MOST_NUMBERS = 20;

const PAPERS = ["quote", "invoice"] as const;
type Paper = (typeof PAPERS)[number];

export function sendPaperPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Send a quote or an invoice", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [SEND_PAPER_PATH]: {
        post: {
          operationId: SEND_PAPER_TOOL,
          summary: "Mails a quote or an invoice of the business to its customer as the PDF, after the person's yes on a card",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["paper", "number"],
                  properties: {
                    paper: { type: "string", enum: [...PAPERS] },
                    number: { type: "string", description: "Its number, as the record has it" },
                    email: { type: "string", description: "Only when the person gave another address than the customer's own" },
                    address: { type: "string", description: "The customer's street or postal address as the person told it, a line each. It goes on the paper and is kept with the customer" },
                    without_address: { type: "boolean", description: "Only when the person said to send it without the customer's address" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "sent_to: where it went" } },
        },
      },
    },
  };
}

const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");
const TELL = "Tell the person in plain words. Never write the quote or invoice out in a message instead, and never make a PDF of it yourself.";

export type PaperAsked = { paper: Paper; number: string; email?: string; address?: string; withoutAddress?: true };
/** What the call names, or undefined when it doesn't say which quote or invoice. */
export function paperAsked(body: Record<string, unknown>): PaperAsked | undefined {
  const paper = PAPERS.find((p) => p === body.paper);
  const number = text(body.number);
  const email = text(body.email);
  const address = text(body.address);
  const without = body.without_address === true || body.without_address === "true";
  if (!paper || !number || number.length > 140 || email.length > 320 || address.length > 1_000) return undefined;
  return { paper, number, ...(email ? { email } : {}), ...(address ? { address } : {}), ...(without ? { withoutAddress: true } : {}) };
}

export type SendPaperDeps = { gateway: (stick: string, requestedBy: string | undefined) => Promise<GatewayCall | undefined> };
export type SendPaperReply = { status: 200 | 400 | 403 | 503; body: Record<string, unknown> };

const payload = (a: PaperAsked) => ({ name: a.number, paper: a.paper, ...(a.email ? { email: a.email } : {}), ...(a.address ? { address: a.address } : {}) });

/** One send_paper call from a Stick's run, after the person's yes. Pure apart from deps; tested. */
export async function sendPaper(deps: SendPaperDeps, stick: string, requestedBy: string | undefined, body: Record<string, unknown>): Promise<SendPaperReply> {
  const no = (status: 400 | 403 | 503, error: string): SendPaperReply => ({ status, body: { error: `${error} Nothing was sent. ${TELL}` } });
  const asked = paperAsked(body);
  if (!asked) return no(400, 'Say which one: paper is "quote" or "invoice", and number is its number in the books. Without one in the books yet, make the record first.');
  const who = (requestedBy ?? "").trim();
  if (!who) return no(403, "A quote or an invoice goes out only when a person of the business asks, in your own chat.");
  const call = await deps.gateway(stick, who);
  if (!call) return no(503, "This Stick has no Pulsar account yet.");
  let said: { sent_to?: unknown; problem?: unknown } | null | undefined;
  try {
    said = (await call(SEND_CMD, payload(asked))) as typeof said;
  } catch (error) {
    return no(400, `The PDF could not be sent: ${(error instanceof Error ? error.message : "Pulsar did not answer").replace(/\.$/, "")}.`);
  }
  if (!text(said?.sent_to)) return no(400, problemOf(said) || "The PDF could not be sent.");
  return { status: 200, body: { sent_to: text(said!.sent_to), note: `The ${asked.paper} went out by email as its PDF. Say so in a few words; don't repeat what stands in it.` } };
}

const MISSING = ["own", "customer", "both"] as const;
/** address: the one that was told, as it will stand on it. addressMissing: whose a tax invoice above R5,000 still wants (pay erp, by_hand.py). */
export type PaperLook = { paper: Paper; number: string; to: string; customer: string; amount: unknown; currency: unknown; draft: boolean; address?: string; addressMissing?: (typeof MISSING)[number] };
/** What the card about it has to say. Read only, as the person who asked; a problem is Pulsar's own sentence. */
export async function lookAtPaper(deps: SendPaperDeps, stick: string, requestedBy: string | undefined, args: Record<string, unknown>): Promise<PaperLook | { problem: string } | undefined> {
  const asked = paperAsked(args);
  const who = (requestedBy ?? "").trim();
  if (!asked || !who) return undefined;
  const call = await deps.gateway(stick, who);
  const said = (await call?.(SEND_CMD, { ...payload(asked), look: 1 })) as Record<string, unknown> | null | undefined;
  const problem = problemOf(said);
  if (problem) return { problem };
  if (!said || !text(said.to)) return undefined;
  const missing = MISSING.find((m) => m === said.address_missing);
  return {
    paper: asked.paper, number: text(said.name) || asked.number, to: text(said.to), customer: text(said.customer), amount: said.amount, currency: said.currency, draft: said.draft === true,
    ...(text(said.address) ? { address: text(said.address) } : {}), ...(missing ? { addressMissing: missing } : {}),
  };
}

/**
 * Turns an invoice back, before anybody is asked about it, that the customer's address is still missing on (agent queue item
 * 1289). Undefined lets it go on to its card, and so does a person who wants it sent without: the card then says what is missing.
 */
export async function addressGuard(deps: SendPaperDeps, at: { stick: string; requestedBy?: string; args: Record<string, unknown> }): Promise<string | undefined> {
  if (paperAsked(at.args)?.withoutAddress) return undefined;
  const found = await lookAtPaper(deps, at.stick, at.requestedBy, at.args).catch(() => undefined);
  if (!found || "problem" in found || (found.addressMissing !== "customer" && found.addressMissing !== "both")) return undefined;
  return `Nothing was sent, and nobody was asked. ${found.number} is a tax invoice above R5,000, which needs the address of ${found.customer || "the customer"}, and there is none here. Ask the person for it in one line, then send it again with address. When they don't have it or want it sent as it is, send it again and set without_address to true.`;
}

// ---- a message that writes one out -----------------------------------------------------------------------------------

/** The steps that send words or a file to somebody, and where each has its words. */
const WORDS_OF: Readonly<Record<string, readonly string[]>> = {
  gmail_send: ["subject", "body"],
  m365_send_mail: ["subject", "body"],
  email_send: ["subject", "body"],
  send_email: ["subject", "body", "text"],
  whatsapp_send_text: ["text"],
  whatsapp_send_template: ["variables"],
  whatsapp_send_file: ["caption"],
};
const FILES_OF: readonly string[] = ["attachments", "filename", "link"];

const flat = (v: unknown): string => (Array.isArray(v) ? v.map(flat).join("\n") : v && typeof v === "object" ? Object.values(v).map(flat).join("\n") : text(v));
const AMOUNTS = /(?:\bZAR|\bUSD|\bEUR|\bGBP|\bR|[$€£])\s?\d[\d\s.,]*|\b\d{1,3}(?:[ ,]\d{3})*[.,]\d{2}\b/g;
/** Letters with a number in them, as a quote's or an invoice's number is, and a bare number right after its name. */
const NUMBERS = /\b[A-Za-z]{2,}[A-Za-z0-9/_-]*\d(?![A-Za-z0-9])|(?<=\b(?:invoice|quote|quotation)\s*(?:number|no\.?|nr\.?|#)?\s*#?\s*)\d{1,12}\b/gi;
const A_PAPER = /\b(?:quote|quotation|invoice)\b/i;
const ITS_SUM = /\b(?:sub-?total|total|amount due|excl(?:uding|\.)?\s+VAT|incl(?:uding|\.)?\s+VAT)\b/i;
const CHASING = /\b(?:over\s?due|outstanding|owed|owes?|owing|balance|late|unpaid|past due|reminder|arrears|statement|still to pay|not (?:yet )?(?:been )?paid)\b/i;

export type Written = { numbers: string[]; typed: boolean };
/** What of a quote or invoice a message might write out, before Pulsar is asked. Undefined: nothing. Pure; tested. */
export function writtenOut(tool: string, args: Record<string, unknown>): Written | undefined {
  const fields = WORDS_OF[tool];
  if (!fields) return undefined;
  const words = fields.map((f) => flat(args[f])).join("\n");
  const files = FILES_OF.map((f) => flat(args[f])).join("\n").replace(/\//g, " ");
  const amounts = (words.match(AMOUNTS) ?? []).length;
  // A word about it ("I sent you quote QTN-7 this morning") is no quote. An amount with its number is, and so is a file.
  const found = [...(amounts ? (words.match(NUMBERS) ?? []) : []), ...(files.match(NUMBERS) ?? [])];
  const numbers = [...new Set(found.flatMap((n) => [n, n.toUpperCase()]))].slice(0, MOST_NUMBERS);
  const typed = amounts >= 3 && A_PAPER.test(words) && ITS_SUM.test(words) && !CHASING.test(words);
  return numbers.length || typed ? { numbers, typed } : undefined;
}

export const notWrittenOut = (numbers: readonly string[]): string =>
  `Nothing was sent, and nobody was asked. ${numbers.join(", ")} hasn't gone to the customer yet, and a quote or an invoice goes out as its PDF, never written out in a message or as a file of your own. Use ${SEND_PAPER_TOOL} with its number: the system makes the PDF and mails it. If that can't be done, tell the person why, and don't write it out.`;
export const SEEMS_WRITTEN = `Nothing was sent, and nobody was asked. This message seems to write out a quote or an invoice with its amounts. The business's own goes out as its PDF: make the record if there is none yet, then use ${SEND_PAPER_TOOL} with its number. Writing what a customer still owes is fine. If this isn't the business's own quote or invoice, send the same message again.`;

/**
 * Turns a message back that writes out a quote or an invoice which its customer hasn't got yet. Undefined: it may go on to
 * its card. Pulsar knows which numbers are one; without an answer, or on an older server, nothing is held up.
 */
export function paperGuard(gateway: SendPaperDeps["gateway"], now: () => number = Date.now) {
  const said = new Map<string, number>();
  return async (at: { stick: string; thread: string; requestedBy?: string; tool: string; args: Record<string, unknown> }): Promise<string | undefined> => {
    const written = writtenOut(at.tool, at.args);
    if (!written) return undefined;
    if (written.numbers.length) {
      const call = await gateway(at.stick, at.requestedBy).catch(() => undefined);
      const answer = (await call?.(NOT_SENT_CMD, { names: written.numbers }).catch(() => undefined)) as { names?: unknown } | null | undefined;
      const open = Array.isArray(answer?.names) ? answer.names.map(text).filter(Boolean) : [];
      if (open.length) return notWrittenOut(open);
    }
    if (!written.typed) return undefined;
    // Only a guess from its words, so it is said once: somebody else's quote is a fair thing to write about.
    const key = `${at.thread}:${at.tool}`;
    const before = said.get(key);
    if (before !== undefined && now() - before < 30 * 60_000) {
      said.delete(key);
      return undefined;
    }
    if (said.size > 5000) said.clear();
    said.set(key, now());
    return SEEMS_WRITTEN;
  };
}
