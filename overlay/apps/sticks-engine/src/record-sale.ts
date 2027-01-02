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
//   - "Sam paid me for Friday's water" is what "payment" (item 1283): money for a sale or an invoice that was still owed. Pulsar
//     says which one it is for, and when that isn't clear it names them and becomes no card. A part that is paid at once is
//     received on the sale itself. A payment told wrong is taken back by its own number.
//   - Somebody who fills in a week or a month tells several sales in one go: sales, each with its own day (item 1292). One card
//     names every one of them, one yes writes them all or none.
//   - A month that was written down wrong is put right the same way (item 1294): correct and take_back take several in sales,
//     each with the number of the one it is about.
//   - A sale that the person calls wholesale takes each product's wholesale price (Ray 2027-01-02: "just say wholesale"). What has
//     none sells at its normal price, and the card and the Stick say so.
//   - All of it needs the person who asked, and that person may do it themselves. The Stick's own rights stay as they are.
import { randomUUID } from "node:crypto";
import type { GatewayCall } from "./plugin-tools.js";
import { problemOf } from "./pulsar-answer.js";

export const RECORD_SALE_PLUGIN = "record-sale";
export const RECORD_SALE_TOOL = "record_sale";
export const RECORD_SALE_PATH = "/internal/record-sale";
export const RECORD_SALE_CMD = "api.erp.sales.record_for";
/** Pulsar takes no more in one sale (AT_ONCE). */
export const PRODUCTS_IN_A_SALE = 20;
/** Nor more sales on one card (SALES_AT_ONCE): a month, told day by day. */
export const SALES_AT_ONCE = 31;

const WHATS = ["add", "payment", "correct", "take_back"] as const;
const PAID = ["cash", "bank", "later"] as const;
type What = (typeof WHATS)[number];
type Paid = (typeof PAID)[number];

const ITEMS = {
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
};

export function recordSalePluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Write down a sale", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [RECORD_SALE_PATH]: {
        post: {
          operationId: RECORD_SALE_TOOL,
          summary: "Writes down a sale that was made with its money, or money for one that was owed, corrects one or takes one back, after the person's yes on a card",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["what"],
                  properties: {
                    what: { type: "string", enum: [...WHATS] },
                    sale: { type: "string", description: "The number of the sale to correct, to take back or that was paid" },
                    items: ITEMS,
                    sales: {
                      type: "array",
                      maxItems: SALES_AT_ONCE,
                      description: "Several sales in one go. For add each has its own day and items, for correct its number in sale too, for take_back its number alone",
                      items: {
                        type: "object",
                        properties: {
                          sale: { type: "string" },
                          day: { type: "string", description: "Like 2027-01-02; today when left out" },
                          items: ITEMS,
                          paid: { type: "string", enum: [...PAID] },
                          received: { type: "number" },
                          customer: { type: "string" },
                          new_customer: { type: "boolean" },
                          wholesale: { type: "boolean" },
                        },
                      },
                    },
                    paid: { type: "string", enum: [...PAID], description: "cash unless the person said otherwise; bank for a card or an EFT; later when the customer still owes it" },
                    received: { type: "number", description: "What was paid at once, when a named customer still owes the rest" },
                    amount: { type: "number", description: "For payment: what the person said they got. Left out: all that is owed on it" },
                    everything: { type: "boolean", description: "For payment: it is for all that the customer owes, the oldest first" },
                    payment: { type: "string", description: "For take_back: the number of a payment, to take that alone back" },
                    customer: { type: "string", description: "Only when the person named one" },
                    new_customer: { type: "boolean", description: "It is none of the customers that came close" },
                    wholesale: { type: "boolean", description: "Only when the person called the sale wholesale: each product then sells at its wholesale price" },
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
type OneAsked = { sale?: string; items?: SaleLine[]; paid?: Paid; received?: number; customer?: string; new_customer?: true; wholesale?: true; day?: string };
export type SaleAsked = { what: What; sale: OneAsked & { sales?: OneAsked[]; amount?: number; everything?: true; payment?: string } };

/** A plain amount, undefined for none, or null for what isn't one. */
const amountOf = (v: unknown): number | undefined | null => (!text(v) ? undefined : /^\d+(\.\d{1,2})?$/.test(text(v)) && Number(text(v)) > 0 ? Number(text(v)) : null);

/** What the call says, or a sentence on what is wrong with it. An amount is a plain number: "1,200" can be read two ways. */
export function saleAsked(body: Record<string, unknown>): SaleAsked | string {
  const what = body.what === undefined ? "add" : WHATS.find((w) => w === body.what);
  const sale = text(body.sale).slice(0, 140);
  if (!what) return 'Say what to do ("what"): add, payment, correct or take_back.';
  const payment = text(body.payment).slice(0, 140);
  const told: Record<string, unknown>[] = Array.isArray(body.sales) ? body.sales.map((s) => (isMap(s) ? s : what === "take_back" ? { sale: s } : {})) : [];
  if (told.length > SALES_AT_ONCE) return `That is more than ${SALES_AT_ONCE} sales at once. Do them in parts, the oldest first.`;
  if (what === "take_back") {
    const numbers = told.map((s) => text(s.sale).slice(0, 140));
    if (numbers.some((n) => !n)) return 'Each sale to take back needs its number ("sale").';
    if (numbers.length > 1) return { what, sale: { sales: numbers.map((n) => ({ sale: n })) } };
    return { what, sale: payment ? { payment } : sale || numbers[0] ? { sale: sale || numbers[0]! } : {} };
  }
  if (what === "payment") {
    const common = commonOf(body);
    if (typeof common === "string") return common;
    if (common.paid === "later") return 'Say how it was paid ("paid"): cash, or bank for a card or an EFT.';
    const amount = amountOf(body.amount);
    if (amount === null) return 'What they paid ("amount") has to be a plain number, like 1200 or 12.50. Leave it out when they paid all of it.';
    return { what, sale: { ...(sale ? { sale } : {}), ...(amount ? { amount } : {}), ...(yes(body.everything) ? { everything: true } : {}), ...common } };
  }
  if (told.length) {
    if (Array.isArray(body.items) && body.items.length) return 'Send one sale in "items", or several in "sales", not both.';
    const sales: OneAsked[] = [];
    for (const [n, one] of told.entries()) {
      // what was said for all of them stands beside them: "all by card"
      const asked = oneSale({ paid: body.paid, customer: body.customer, new_customer: body.new_customer, wholesale: body.wholesale, day: body.day, ...one });
      if (typeof asked === "string") return `Sale ${n + 1} of ${told.length}${text(one.day) ? ` (${text(one.day).slice(0, 20)})` : ""}: ${asked}`;
      const number = text(one.sale).slice(0, 140);
      if (what === "correct" && !number) return `Sale ${n + 1} of ${told.length}: say which sale it corrects, by its number ("sale").`;
      sales.push({ ...(what === "correct" ? { sale: number } : {}), ...asked });
    }
    return { what, sale: sales.length === 1 ? sales[0]! : { sales } };
  }
  const asked = oneSale(body);
  return typeof asked === "string" ? asked : { what, sale: { ...(what === "correct" && sale ? { sale } : {}), ...asked } };
}

/** How it was paid, by whom and on which day: cash, nobody named and today when nothing else was said. */
function commonOf(body: Record<string, unknown>): { paid: Paid; customer?: string; day?: string } | string {
  const paid = text(body.paid) ? PAID.find((p) => p === body.paid) : "cash";
  if (!paid) return 'Say how it was paid ("paid"): cash, bank for a card or an EFT, or later when the customer still owes it.';
  const [customer, day] = [text(body.customer).slice(0, 140), text(body.day)];
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return "The day has to look like 2027-01-02. Leave it out for today.";
  return { paid, ...(customer ? { customer } : {}), ...(day ? { day } : {}) };
}

/** One sale: what was sold and for how much, how it was paid, by whom and on which day. Or a sentence on what is wrong with it. */
function oneSale(body: Record<string, unknown>): OneAsked | string {
  const common = commonOf(body);
  if (typeof common === "string") return common;
  const received = amountOf(body.received);
  if (received === null) return 'What was paid at once ("received") has to be a plain number, like 1200 or 12.50. Leave it out when all of it was paid.';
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
  return { items, ...common, ...(received ? { received } : {}), ...(yes(body.new_customer) ? { new_customer: true } : {}), ...(yes(body.wholesale) ? { wholesale: true } : {}) };
}

export type Sale = {
  number: string;
  customer: string;
  day: string;
  paid: Paid;
  total: number;
  /** What the customer still owes of it. */
  owed: number;
  vat: number;
  lines: Array<{ title: string; qty: number; unit: string; amount: number }>;
  stock: Array<{ title: string; left: number }>;
  newCustomer: boolean;
  stockLeftAlone: boolean;
  wholesale: boolean;
  /** Called wholesale, and these have no wholesale price. */
  atNormalPrice: string[];
};
/** Money for what was owed. for: each invoice it goes on, what was sold on it and what is left of it; no number for what was owed before Sticks. */
export type Money = {
  customer: string;
  day: string;
  paid: Paid;
  amount: number;
  payments: string[];
  for: Array<{ sale: string; day: string; what: string; amount: number; left: number }>;
  left: number;
};
/** were: what several sales were before, each in the place of the one in sales that it became. */
export type SaleLook = { what: What; business: string; currency: string; today: string; sold?: Sale; sales?: Sale[]; was?: Sale; were?: Sale[]; payment?: Money; paymentWas?: Money };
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
    owed: Number(v.owed) || 0,
    vat: Number(v.vat) || 0,
    lines: rows("lines").map((l) => ({ title: text(l.title), qty: Number(l.qty), unit: text(l.unit), amount: Number(l.amount) })),
    stock: rows("stock").map((s) => ({ title: text(s.title), left: Number(s.left) })),
    newCustomer: v.new_customer === true,
    stockLeftAlone: v.stock_left_alone === true,
    wholesale: v.wholesale === true,
    atNormalPrice: (Array.isArray(v.at_normal_price) ? v.at_normal_price : []).map(text).filter(Boolean),
  };
  return sale.number && paid && Number.isFinite(sale.total) && sale.lines.length && sale.lines.every((l) => l.title && Number.isFinite(l.qty) && Number.isFinite(l.amount)) ? { ...sale, paid } : undefined;
}

function readMoney(v: unknown): Money | undefined {
  if (!isMap(v)) return undefined;
  const money = {
    customer: text(v.customer),
    day: text(v.day),
    amount: Number(v.amount),
    payments: (Array.isArray(v.payments) ? v.payments : []).map(text).filter(Boolean),
    for: (Array.isArray(v.for) ? v.for : []).filter(isMap).map((f) => ({ sale: text(f.sale), day: text(f.day), what: text(f.what), amount: Number(f.amount), left: Number(f.left) })),
    left: Number(v.left),
  };
  const paid = PAID.find((p) => p === v.paid);
  const sure = money.customer && paid && money.payments.length && money.for.length && [money.amount, money.left, ...money.for.flatMap((f) => [f.amount, f.left])].every(Number.isFinite);
  return sure ? { ...money, paid: paid! } : undefined;
}

/** Pulsar's answer, checked: every one of several sales is there, a sale that was added or corrected is there, and so is the one that a correction or a take-back is about, or the payment. */
function readLook({ what, sale }: SaleAsked, said: unknown): SaleLook | undefined {
  const a = isMap(said) ? said : {};
  const base = { what, business: text(a.business), currency: text(a.currency), today: text(a.today) };
  if (what === "payment") {
    const payment = readMoney(a.payment);
    return payment && { ...base, payment };
  }
  if (sale.payment) {
    const paymentWas = readMoney(a.payment_was);
    return paymentWas && { ...base, paymentWas };
  }
  if (sale.sales) {
    const all = (v: unknown) => (Array.isArray(v) ? v : []).map(readSale).filter((s) => s !== undefined);
    const [sales, were] = [all(a.sales), all(a.were)];
    const count = sale.sales.length;
    if (sales.length !== (what === "take_back" ? 0 : count) || were.length !== (what === "add" ? 0 : count)) return undefined;
    return { ...base, ...(sales.length ? { sales } : {}), ...(were.length ? { were } : {}) };
  }
  const [sold, was] = [readSale(a.sold), readSale(a.was)];
  if (!!sold !== (what !== "take_back") || !!was !== (what !== "add")) return undefined;
  return { ...base, ...(sold ? { sold } : {}), ...(was ? { was } : {}) };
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
    const found = readLook(asked, said);
    if (found) return { ok: true, look: found };
  }
  return look ? { ok: false, status: 503, error: "The books could not be reached just now. Try again in a while." } : { ok: false, status: 503, error: UNSURE, unsure: true };
}

const names = (sales: Sale[]): string[] => [...new Set(sales.flatMap((s) => s.atNormalPrice))];
/** What of a wholesale sale went at its normal price, for the card and for the Stick. */
export const atNormal = (sales: Sale[]): string => (names(sales).length ? `No wholesale price is set for ${names(sales).join(", ")}, so ${names(sales).length === 1 ? "it sells at its normal price" : "these sell at their normal price"}.` : "");
const sayNormal = (sales: Sale[]): string => (names(sales).length ? ` Say this too: ${atNormal(sales)}` : "");
const COUNT_AGAIN = " Their stock count holds fewer than were sold, so the stock stays as it was: say that they should count it again.";

/** What several sales come to, in whole cents. */
export const together = (sales: Sale[]): number => sales.reduce((sum, s) => sum + Math.round(s.total * 100), 0) / 100;

/** One record_sale call from a Stick's run, after the person's yes. Pure apart from deps; tested. */
export async function recordSale(deps: RecordSaleDeps, stick: string, requestedBy: string | undefined, body: Record<string, unknown>): Promise<RecordSaleReply> {
  const r = await ask(deps, stick, requestedBy, body, false);
  if (!r.ok) return { status: r.status, body: { error: `${r.error} ${r.unsure ? "" : "Nothing was written down. "}Tell the person in plain words.` } };
  const { sold, sales, was, were, currency, payment, paymentWas } = r.look;
  const money = (m: Money) => ({
    customer: m.customer, amount: m.amount, currency, paid: m.paid, day: m.day, payments: m.payments,
    for: m.for.map((f) => ({ ...(f.sale ? { sale: f.sale, sold: f.what, day: f.day } : { sold: "owed from before Sticks" }), amount: f.amount, still_owed: f.left })), still_owed_by_them: m.left,
  });
  if (payment) {
    return {
      status: 200,
      body: {
        payment: money(payment),
        note: "Say in one short line, under 140 characters, who paid, how much and how, and what they still owe if anything. Ask nothing else. Keep the payment's number for yourself: take_back needs it as payment.",
      },
    };
  }
  if (paymentWas) return { status: 200, body: { payment_taken_back: money(paymentWas), note: "Say so in one short line, and that it is owed again." } };
  const facts = (s: Sale) => ({ sale: s.number, sold: s.lines.map((l) => ({ product: l.title, qty: l.qty, amount: l.amount })), total: s.total, ...(s.owed && s.paid !== "later" ? { still_owed: s.owed } : {}), currency, paid: s.paid, day: s.day, ...(s.customer ? { customer: s.customer } : {}), ...(s.wholesale ? { wholesale: true } : {}) });
  if (were && !sales) {
    return { status: 200, body: { taken_back: were.map(facts), count: were.length, total: together(were), currency, note: "Say in one short line how many sales you took back and how much together. Don't list them." } };
  }
  if (sales) {
    return {
      status: 200,
      body: {
        sales: sales.map(facts),
        ...(were ? { in_place_of: were.map((s) => s.number) } : {}),
        count: sales.length,
        total: together(sales),
        currency,
        note:
          `Say in one short line, under 140 characters, how many sales you ${were ? "put right" : "wrote down"}, for which days and how much together. Don't list them. Ask nothing else. ` +
          "Keep each sale's number for yourself: correct and take_back need it." + sayNormal(sales) + (sales.some((s) => s.stockLeftAlone) ? COUNT_AGAIN : ""),
      },
    };
  }
  if (!sold) return { status: 200, body: { taken_back: facts(was!), note: "Say so in one short line." } };
  return {
    status: 200,
    body: {
      ...facts(sold),
      ...(sold.stock.length ? { left: sold.stock.map((s) => ({ product: s.title, left: s.left })) } : {}),
      note:
        "Say in one short line, under 140 characters, what you wrote down: how many of what, the money and how it was paid, so that they can correct you. Ask nothing else. " +
        "Keep the sale's number for yourself: correct and take_back need it." +
        sayNormal([sold]) +
        (sold.stockLeftAlone ? COUNT_AGAIN : ""),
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
