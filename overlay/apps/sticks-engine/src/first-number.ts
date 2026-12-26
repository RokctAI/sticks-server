// The number a business's first quote, invoice, order, delivery note or purchase order gets (agent queue item 1080; Ray
// 2026-12-26: "Or you let them set numbering on first use of invoices or whichever doc"). A new business often
// doesn't want to start at 1 (Ray 2026-12-26), and one that comes from another system goes on from its old numbers. The app and the website ask it themselves; this is a Stick's way:
//   - A run starts with one line while a number is still to be chosen, so the Stick asks before the owner is shown an
//     approval for a paper that can't be made yet.
//   - The proxy refuses to make the first paper of a kind until it is answered, whatever the Stick was told.
//   - set_first_number (patch 0129) saves the answer. A number counts only when the person typed it in this chat, so a Stick
//     can't make one up or take it from a file. Pulsar then checks that this person runs the business or keeps its books
//     (pay api.erp.numbers.start, with the engine's signed requester), and that the number isn't used yet.
// Which papers still wait is Pulsar's answer (api.erp.numbers.still_open). A server without that call has nothing to ask.
import type { GatewayCall } from "./plugin-tools.js";

export const FIRST_NUMBER_PLUGIN = "first-number";
export const FIRST_NUMBER_PATH = "/internal/first-number";
export const FIRST_NUMBER_TOOL = "set_first_number";
export const STILL_OPEN_CMD = "api.erp.numbers.still_open";
export const START_CMD = "api.erp.numbers.start";
const MAX_NUMBER = 40;
const OPEN_MS = 5 * 60_000;
const NONE_MS = 6 * 60 * 60_000;

/** Pulsar's record type, its kind there, and what a person calls it. */
export const PAPERS = [
  { doctype: "Quotation", kind: "quotes", name: "quote" },
  { doctype: "Sales Invoice", kind: "invoices", name: "invoice" },
  { doctype: "Sales Order", kind: "orders", name: "order" },
  { doctype: "Delivery Note", kind: "delivery_notes", name: "delivery note" },
  { doctype: "Purchase Order", kind: "purchase_orders", name: "purchase order" },
] as const;
export type Paper = (typeof PAPERS)[number];
export const paperOf = (doctype: unknown): Paper | undefined => PAPERS.find((p) => p.doctype === doctype);

export function firstNumberPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "First number", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [FIRST_NUMBER_PATH]: {
        post: {
          operationId: FIRST_NUMBER_TOOL,
          summary: "Saves which number the business's first quote, invoice, order, delivery note or purchase order gets, as the person answered.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["paper"],
                  properties: {
                    paper: { type: "string", enum: PAPERS.map((p) => p.name) },
                    number: { type: "string", description: "The number as they typed it, letters and all. Leave it out for Start at 1" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "number: what the first one gets" } },
        },
      },
    },
  };
}

/** The papers whose first number is still to be chosen, for this Stick and the person who asked it. */
export async function stillOpen(call: GatewayCall): Promise<Paper[]> {
  const said = (await call(STILL_OPEN_CMD, {}).catch(() => undefined)) as { kinds?: unknown } | null | undefined;
  const kinds = Array.isArray(said?.kinds) ? said.kinds : [];
  return PAPERS.filter((p) => kinds.includes(p.kind));
}

/** The same, kept for a while, so that a run doesn't ask Pulsar each time. Nothing left to choose stays so. */
export function stillOpenLook(gateway: (stick: string, name: string) => Promise<GatewayCall | undefined>, now: () => number = Date.now) {
  const kept = new Map<string, { open: Paper[]; until: number }>();
  return async (stick: string, name: string): Promise<Paper[]> => {
    const key = `${stick}:${name.toLowerCase()}`;
    const have = kept.get(key);
    if (have && have.until > now()) return have.open;
    const call = await gateway(stick, name);
    const open = call ? await stillOpen(call) : [];
    if (kept.size > 5000) kept.clear();
    kept.set(key, { open, until: now() + (open.length ? OPEN_MS : NONE_MS) });
    return open;
  };
}

const how = (paper: string): string =>
  `Ask with ask_user: "Which number does your first ${paper} get?", with the choices "Choose my own number" and "Start at 1". ` +
  `On the first, ask them to type it, letters and all, like INV-1001, or the next one of their old numbers. Save the answer with ${FIRST_NUMBER_TOOL}, then make the ${paper}.`;

/** The line at the end of a run's instructions. Undefined when nothing is left to choose. Pure; tested. */
export function firstNumberNote(open: readonly Paper[]): string | undefined {
  if (!open.length) return undefined;
  const list = open.map((p) => p.name).join(", ");
  return (
    `This business has not made its first one of these yet, and whoever runs it chooses its number once: ${list}. ` +
    `Only when you are asked to make one, and before you create it: ${how(open.length === 1 ? open[0]!.name : "quote (or whichever it is)")} ` +
    "Never choose the number yourself, and never bring this up when nobody asked for such a paper."
  );
}

/** What the Stick is told in place of a first paper without a chosen number. */
export const firstNumberRefusal = (p: Paper): string => `This is the business's first ${p.name}, and its number isn't chosen yet. Nothing was made. ${how(p.name)}`;

const plain = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();

/** Whether `number` stands in what a person typed, on its own: "INV-10" isn't in "INV-1042". Pure; tested. */
export function typedIn(texts: readonly string[], number: string): boolean {
  const want = plain(number);
  return texts.some((text) => {
    const said = plain(text);
    for (let at = said.indexOf(want); at >= 0; at = said.indexOf(want, at + 1)) {
      if (!/[a-z0-9]/.test(said[at - 1] ?? "") && !/[a-z0-9]/.test(said[at + want.length] ?? "")) return true;
    }
    return false;
  });
}

export type FirstNumberDeps = {
  /** What people typed in this chat of this Stick lately. */
  typed: (threadId: string, stick: string) => Promise<string[]>;
  gateway: (stick: string, requestedBy: string) => Promise<GatewayCall | undefined>;
};
export type FirstNumberReply = { status: 200 | 400 | 403 | 503; body: Record<string, unknown> };

/** One set_first_number call from a Stick's run. Pure apart from deps; tested. */
export async function setFirstNumber(deps: FirstNumberDeps, stick: string, threadId: string, requestedBy: string | undefined, body: Record<string, unknown>): Promise<FirstNumberReply> {
  const no = (status: 400 | 403 | 503, error: string): FirstNumberReply => ({ status, body: { error: `${error} Nothing was changed.` } });
  const paper = PAPERS.find((p) => p.name === body.paper);
  if (!paper) return no(400, `paper must be one of: ${PAPERS.map((p) => p.name).join(", ")}.`);
  if (body.number !== undefined && body.number !== null && typeof body.number !== "string") return no(400, "number must be text, as they typed it.");
  const number = (body.number ?? "").trim();
  if (number.length > MAX_NUMBER) return no(400, "That is too long to be a number.");
  const who = (requestedBy ?? "").trim();
  if (!who) return no(403, "Only the person who runs the business chooses this. Ask in the chat, and save it once they answer.");
  if (number && !typedIn(await deps.typed(threadId, stick), number)) return no(400, "They did not type that number in this chat. Ask them to type the next one, letters and all, and save it exactly like that.");
  const call = await deps.gateway(stick, who);
  if (!call) return no(503, "This Stick has no Pulsar account yet.");
  const said = (await call(START_CMD, { kind: paper.kind, ...(number ? { number } : {}) })) as { number?: unknown; problem?: unknown } | null | undefined;
  if (typeof said?.number === "string") return { status: 200, body: { number: said.number, note: `The first ${paper.name} gets this number, and they count on from there.` } };
  return no(400, typeof said?.problem === "string" ? said.problem : "Pulsar did not save it.");
}
