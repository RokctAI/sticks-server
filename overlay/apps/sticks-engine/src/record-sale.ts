// A sale that a person tells their Stick is written down with its money (agent queue item 1281). Ray asked for a cashier that
// records sales when he says "I sold ..." (2027-01-01). A cashier could only make an order, which waits to be delivered and
// billed, so the sale counted in no turnover and no money showed as received.
//   - record_sale says what was sold. Pulsar makes it a confirmed invoice of that day with its payment (pay erp,
//     api.erp.sales.record_for): cash unless the person said otherwise, or owed by a customer when it was on credit.
//   - One yes a sale: the person sees it on a card each time, in every approval mode and never as a rule (patch 0162). The card says
//     what was sold, for how much, how it was paid, and whose books it goes in (ask-words.ts).
//   - Pulsar looks at it before the card. What it wouldn't take is said to the Stick and becomes no card (saleGuard): a product
//     it doesn't know, no price anywhere, a day that is still to come.
//   - A wrong one is corrected or taken back by its number, with a yes of its own. Nothing is deleted: the old one stays in
//     the books as cancelled.
//   - Both need the person who asked, and that person may do it themselves. The Stick's own rights stay as they are.
import { randomUUID } from "node:crypto";
import type { GatewayCall } from "./plugin-tools.js";
import { problemOf } from "./pulsar-answer.js";

export const RECORD_SALE_PLUGIN = "record-sale";
export const RECORD_SALE_TOOL = "record_sale";
export const RECORD_SALE_PATH = "/internal/record-sale";
export const RECORD_SALE_CMD = "api.erp.sales.record_for";
/** Pulsar takes no more in one sale (AT_ONCE). */
export const PRODUCTS_IN_A_SALE = 20;

const WHATS = ["add", "correct", "take_back"] as const;
const PAID = ["cash", "bank", "later"] as const;
type What = (typeof WHATS)[number];
type Paid = (typeof PAID)[number];

export function recordSalePluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Write down a sale", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [RECORD_SALE_PATH]: {
        post: {
          operationId: RECORD_SALE_TOOL,
          summary: "Writes down a sale that was made with its money, corrects one or takes one back, after the person's yes on a card",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["what"],
                  properties: {
                    what: { type: "string", enum: [...WHATS] },
                    sale: { type: "string", description: "The number of the sale to correct or take back" },
                    items: {
                      type: "array",
                      maxItems: PRODUCTS_IN_A_SALE,
                      items: {
                        type: "object",
                        required: ["product", "qty"],
                        properties: {
                          product: { type: "string", description: "Its name as the business has it" },
                          qty: { type: "number" },
                          price: { type: "number", description: "What the person said one was sold for" },
                          total: { type: "number", description: "What the person said they got for this line together" },
                          not_listed: { type: "boolean", description: "It is none of the business's products: write it down by its name" },
                        },
                      },
                    },
                    paid: { type: "string", enum: [...PAID], description: "cash unless the person said otherwise; bank for a card or an EFT; later when the customer still owes it" },
                    customer: { type: "string", description: "Only when the person named one" },
                    new_customer: { type: "boolean", description: "It is none of the customers that came close" },
                    day: { type: "string", description: "Only when it wasn't today: 2027-01-02" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "The sale as it stands in the books" } },
        },
      },
    },
  };
}

const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).replace(/\s+/g, " ").trim() : "");
const yes = (v: unknown): boolean => v === true || v === "true";
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export type SaleLine = { product: string; qty: number; price?: number; total?: number; not_listed?: true };
export type SaleAsked = { what: What; sale: { sale?: string; items?: SaleLine[]; paid?: Paid; customer?: string; new_customer?: true; day?: string } };

/** What the call says, or a sentence on what is wrong with it. An amount is a plain number: "1,200" can be read two ways. */
export function saleAsked(body: Record<string, unknown>): SaleAsked | string {
  const what = body.what === undefined ? "add" : WHATS.find((w) => w === body.what);
  const sale = text(body.sale).slice(0, 140);
  if (!what) return 'Say what to do ("what"): add, correct or take_back.';
  if (what === "take_back") return { what, sale: { ...(sale ? { sale } : {}) } };
  const all = Array.isArray(body.items) ? body.items : [];
  if (!all.length) return 'Say what was sold ("items"): each product with how many.';
  if (all.length > PRODUCTS_IN_A_SALE) return `That is more than ${PRODUCTS_IN_A_SALE} products in one sale. Write it down in parts.`;
  const items: SaleLine[] = [];
  for (const raw of all) {
    const i = isMap(raw) ? raw : {};
    const product = text(i.product);
    if (!product || product.length > 140) return "Each line needs the product's name, of 140 characters at most.";
    const qty = text(i.qty) || "1";
    if (!/^\d+(\.\d{1,3})?$/.test(qty) || Number(qty) <= 0) return `How many of "${product}" has to be a plain number, like 3 or 1.5.`;
    const [price, total] = [text(i.price), text(i.total)];
    for (const given of [price, total]) if (given && !/^\d+(\.\d{1,2})?$/.test(given)) return `The money for "${product}" has to be a plain number, like 1200 or 12.50.`;
    if (price && total && Math.round(Number(price) * Number(qty) * 100) !== Math.round(Number(total) * 100)) return `The price and the total of "${product}" don't fit each other. Send only what the person said.`;
    items.push({ product, qty: Number(qty), ...(price ? { price: Number(price) } : total ? { total: Number(total) } : {}), ...(yes(i.not_listed) ? { not_listed: true } : {}) });
  }
  const paid = text(body.paid) ? PAID.find((p) => p === body.paid) : "cash";
  if (!paid) return 'Say how it was paid ("paid"): cash, bank for a card or an EFT, or later when the customer still owes it.';
  const [customer, day] = [text(body.customer).slice(0, 140), text(body.day)];
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return "The day has to look like 2027-01-02. Leave it out for today.";
  return {
    what,
    sale: { ...(what === "correct" && sale ? { sale } : {}), items, paid, ...(customer ? { customer } : {}), ...(yes(body.new_customer) ? { new_customer: true } : {}), ...(day ? { day } : {}) },
  };
}

export type Sale = {
  number: string;
  customer: string;
  day: string;
  paid: Paid;
  total: number;
  vat: number;
  lines: Array<{ title: string; qty: number; unit: string; amount: number }>;
  stock: Array<{ title: string; left: number }>;
  newCustomer: boolean;
  stockLeftAlone: boolean;
};
export type SaleLook = { what: What; business: string; currency: string; today: string; sold?: Sale; was?: Sale };
export type RecordSaleDeps = {
  gateway: (stick: string, requestedBy: string | undefined) => Promise<GatewayCall | undefined>;
  /** Whether the business's owner lets this Stick see invoices (record-access.ts); else the words for the Stick. */
  maySee: (stick: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  /** Between two tries; a test waits for nothing. */
  pause?: () => Promise<unknown>;
};
export type RecordSaleReply = { status: 200 | 400 | 403 | 503; body: Record<string, unknown> };

function readSale(v: unknown): Sale | undefined {
  if (!isMap(v)) return undefined;
  const rows = (key: string) => (Array.isArray(v[key]) ? (v[key] as unknown[]).filter(isMap) : []);
  const paid = PAID.find((p) => p === v.paid);
  const sale = {
    number: text(v.sale),
    customer: text(v.customer),
    day: text(v.day),
    total: Number(v.total),
    vat: Number(v.vat) || 0,
    lines: rows("lines").map((l) => ({ title: text(l.title), qty: Number(l.qty), unit: text(l.unit), amount: Number(l.amount) })),
    stock: rows("stock").map((s) => ({ title: text(s.title), left: Number(s.left) })),
    newCustomer: v.new_customer === true,
    stockLeftAlone: v.stock_left_alone === true,
  };
  return sale.number && paid && Number.isFinite(sale.total) && sale.lines.length && sale.lines.every((l) => l.title && Number.isFinite(l.qty) && Number.isFinite(l.amount)) ? { ...sale, paid } : undefined;
}

/** Pulsar's answer, checked: a sale that was added or corrected is there, and so is the one that a correction or a take-back is about. */
function readLook(what: What, said: unknown): SaleLook | undefined {
  const a = isMap(said) ? said : {};
  const [sold, was] = [readSale(a.sold), readSale(a.was)];
  if (!!sold !== (what !== "take_back") || !!was !== (what !== "add")) return undefined;
  return { what, business: text(a.business), currency: text(a.currency), today: text(a.today), ...(sold ? { sold } : {}), ...(was ? { was } : {}) };
}

type Said = { ok: true; look: SaleLook } | { ok: false; status: 400 | 403 | 503; error: string; unsure?: true };
const UNSURE = "No answer came back, so it isn't sure whether this was written down. Look first (pulsar_find in the area accounts, doctype Sales Invoice), and only when it isn't there do it again.";

async function ask(deps: RecordSaleDeps, stick: string, requestedBy: string | undefined, body: Record<string, unknown>, look: boolean): Promise<Said> {
  const asked = saleAsked(body);
  if (typeof asked === "string") return { ok: false, status: 400, error: asked };
  const who = (requestedBy ?? "").trim();
  if (!who) return { ok: false, status: 403, error: "A sale is written down only when a person of the business tells you, in your own chat." };
  const see = await deps.maySee(stick);
  if (!see.ok) return { ok: false, status: 403, error: see.message };
  const call = await deps.gateway(stick, who);
  if (!call) return { ok: false, status: 503, error: "This Stick has no Pulsar account yet." };
  // Sent once more when no answer came: under one and the same name it is written once.
  const payload = { ...asked, ...(look ? { look: 1 } : { once: randomUUID() }) };
  for (let tries = 0; tries < 2; tries++) {
    if (tries) await (deps.pause?.() ?? new Promise((done) => setTimeout(done, 1_500)));
    let said: unknown;
    try {
      said = await call(RECORD_SALE_CMD, payload);
    } catch {
      continue;
    }
    const problem = problemOf(said);
    if (problem) {
      if (/^HTTP 5\d\d$/.test(problem)) continue;
      return { ok: false, status: 400, error: `${problem.replace(/\.$/, "")}.` };
    }
    const found = readLook(asked.what, said);
    if (found) return { ok: true, look: found };
  }
  return look ? { ok: false, status: 503, error: "The books could not be reached just now. Try again in a while." } : { ok: false, status: 503, error: UNSURE, unsure: true };
}

/** One record_sale call from a Stick's run, after the person's yes. Pure apart from deps; tested. */
export async function recordSale(deps: RecordSaleDeps, stick: string, requestedBy: string | undefined, body: Record<string, unknown>): Promise<RecordSaleReply> {
  const r = await ask(deps, stick, requestedBy, body, false);
  if (!r.ok) return { status: r.status, body: { error: `${r.error} ${r.unsure ? "" : "Nothing was written down. "}Tell the person in plain words.` } };
  const { sold, was, currency } = r.look;
  const facts = (s: Sale) => ({ sale: s.number, sold: s.lines.map((l) => ({ product: l.title, qty: l.qty, amount: l.amount })), total: s.total, currency, paid: s.paid, day: s.day, ...(s.customer ? { customer: s.customer } : {}) });
  if (!sold) return { status: 200, body: { taken_back: facts(was!), note: "Say so in one short line." } };
  return {
    status: 200,
    body: {
      ...facts(sold),
      ...(sold.stock.length ? { left: sold.stock.map((s) => ({ product: s.title, left: s.left })) } : {}),
      note:
        "Say in one short line, under 140 characters, what you wrote down: how many of what, the money and how it was paid, so that they can correct you. Ask nothing else. " +
        "Keep the sale's number for yourself: correct and take_back need it." +
        (sold.stockLeftAlone ? " Their stock count holds fewer than were sold, so the stock stays as it was: say that they should count it again." : ""),
    },
  };
}

/** What the card about it has to say. Nothing stays written, and it is read as the person who asked; a problem is a sentence of its own. */
export async function lookAtSale(deps: RecordSaleDeps, stick: string, requestedBy: string | undefined, args: Record<string, unknown>): Promise<SaleLook | { problem: string }> {
  const r = await ask(deps, stick, requestedBy, args, true);
  return r.ok ? r.look : { problem: r.error };
}

/** Turns a sale back before anybody is asked about it: undefined lets it go on to its card. */
export async function saleGuard(deps: RecordSaleDeps, at: { stick: string; requestedBy?: string; args: Record<string, unknown> }): Promise<string | undefined> {
  const found = await lookAtSale(deps, at.stick, at.requestedBy, at.args);
  return "problem" in found ? `${found.problem} Nothing was written down. Nobody was asked either.` : undefined;
}
