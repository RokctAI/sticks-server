// What a Stick's question is about, in plain words (agent queue item 759). Built by Claude Duet, 2026-12-23.
//
// When a step needs the person's yes, upstream writes "Allow Pulsar submit?" and puts the rest under it. The Sticks app
// draws the question and never the lines under it, so an owner said yes without seeing which invoice. Here the question
// itself says what the step does, to what, for whom and for how much, with everything that goes out under it in the same
// text (patch 0094 puts it on the card). No tool names. Works with every app version, because it is only the question.
//
//   - First line: the question, short, the facts first. A phone's widget shows only that.
//   - Then every value of the step that the first line leaves out, whole.
//   - A record is read first (`look`), so an invoice shows its customer and its amount as Pulsar has them. Nothing is
//     added up here (Ray 2026-11-21).
//   - Where this can't say what the step is for, the question says so, and offers no yes if the step sends, pays,
//     deletes or submits.
import { type ClearingAnswer, unfound } from "./project-clearing.js";
import type { ProductLook, ProductsLook } from "./save-products.js";
import { atNormal, type Money, type Sale, type SaleLook, together } from "./record-sale.js";
import { paperAsked, type PaperLook } from "./send-paper.js";
import { briefLines } from "./teammate-brief.js";
import { jobLines } from "./teammate-job.js";
import { approvalRuleLabel } from "../../../packages/core/src/runs/approval/approval-rule-settings.ts";

export type Args = Record<string, unknown>;
export type Asked = {
  tool: string;
  args: Args;
  /** Upstream's own question and the lines under it, for a step this file has no sentence for. */
  text: string;
  detail: string;
  /** Why this step was held for a yes, where a reviewer said so. */
  reason: string;
  stick: string;
  thread: string;
  run: string;
};
/**
 * `about`: what the answer was for, on one line, for the card that stays in the chat once the person picked (Ray
 * 2026-12-23: as an answered opportunity shows). `action`: the step alone, for a phone's notification, which names
 * nobody. `yes`: whether the card may offer one.
 */
export type AskWords = { text: string; about: string; action: string; yes: boolean; rule?: RuleOffer; labels?: { allow: string; deny: string }; picture?: AskPicture; recommend?: false; post?: string; own?: { subject?: string; body: string } };
/** A picture that goes out with the step (patch 0151): the app draws it under the question. */
export type AskPicture = { artifactId: string; name: string };
/** A rule a Stick offers: `change` is ask, allow, block or remove; `kind` and `value` are the approval rule's own. */
export type RuleOffer = { change: string; kind: string; value: string };
/** Reads with one of the Stick's own reading tools; undefined when it can't. */
export type Look = (tool: string, args: Args) => Promise<unknown>;

/** More than this can't be read on a card. What is cut is said, and then there is no yes to a step that sends, pays, deletes or submits. */
export const MAX_ASK = 6_000;
/** The owner reads every answer before the plan is made from them; plan-answers.ts takes no more than fits. */
const MAX_PLAN = 12_000;
const MAX_ABOUT = 240;
const LOOK_MS = 8_000;
/** Several sales on one card are each worked out in the books: a month of them takes some five seconds, more on a busy day. */
const LONG_LOOK_MS = 25_000;

const isMap = (v: unknown): v is Args => !!v && typeof v === "object" && !Array.isArray(v);
/** A value on one line: a line break in it can't make up a line of its own. */
const one = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).replace(/\s+/g, " ").trim() : "");
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(one).filter(Boolean) : one(v) ? one(v).split(/\s*[,;]\s*/).filter(Boolean) : []);
const quoted = (v: unknown) => `“${one(v)}”`;
const count = (n: number, thing: string) => `${n} ${thing}${n === 1 ? "" : "s"}`;
const LABELS: Record<string, string> = { doctype: "Kind of record", name: "Name", uid: "Number", uids: "Numbers", ids: "Numbers" };
const label = (key: string) => {
  if (Object.hasOwn(LABELS, key)) return LABELS[key]!;
  const s = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[\s_.-]+/g, " ").trim().toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const people = (names: string[]) => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** An amount as the record has it. A plain number without a currency stays a plain number. */
export function money(value: unknown, currency: unknown): string {
  const n = typeof value === "number" ? value : typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(n)) return one(value);
  const [whole, cents] = Math.abs(n).toFixed(2).split(".");
  const shown = `${whole!.replace(/\B(?=(\d{3})+$)/g, ",")}.${cents}`;
  const c = one(currency);
  return `${n < 0 ? "-" : ""}${c === "ZAR" ? "R" : c ? `${c} ` : ""}${shown}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** A date or a time as it was written: never moved to another time zone. */
export function when(value: unknown): string {
  const s = one(value);
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  if (!m || !MONTHS[Number(m[2]) - 1]) return s;
  const day = `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
  return m[4] ? `${day} at ${m[4]}${m[5] === "Z" ? " (UTC)" : ""}` : day;
}

const DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}.*)?$/;
function value(v: unknown): string {
  if (v === null || v === undefined || v === "") return "(empty)";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") return DATE.test(v.trim()) ? when(v) : v.trim();
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) return v.every((x) => !x || typeof x !== "object") ? v.map(value).join(", ") : `\n${v.map((x) => `- ${isMap(x) ? row(x) : value(x)}`).join("\n")}`;
  return row(v as Args);
}
const row = (r: Args): string =>
  Object.entries(r)
    .filter(([k]) => k !== "doctype")
    .map(([k, v]) => `${label(k)} ${Array.isArray(v) ? v.map((x) => (isMap(x) ? row(x) : value(x))).join("; ") : value(v)}`)
    .join(", ");
/** Every value as a line of its own. */
const lines = (values: Args, but: readonly string[] = []) =>
  Object.entries(values)
    .filter(([k, v]) => !but.includes(k) && v !== undefined)
    .map(([k, v]) => `${label(k)}: ${value(v)}`);

type Said = {
  /** The question. */
  ask: string;
  action: string;
  /** What goes under it. */
  more?: string[];
  /** Set when the question can't say what the step is for: what isn't known. */
  unknown?: string;
  /** It sends, pays, deletes or submits. */
  risky?: boolean;
  /** Where more than MAX_ASK must be read before a yes. */
  max?: number;
  /** Its own words for the card that stays in the chat, where the first line under the question says too little. */
  brings?: string;
  picture?: AskPicture;
  /** False: neither answer is marked, so no app or widget offers a yes where only the first lines show. */
  recommend?: false;
  /** The argument that holds a public post's words. They stand on the card as a draft the person can change (patch 0151). */
  post?: string;
  /** The arguments that hold an email's or a message's words, which the person may change before their yes (patch 0170). */
  own?: { subject?: string; body: string };
};
type Say = (args: Args, look: Look) => Promise<Said> | Said;

const need = (args: Args, ...keys: string[]) => keys.filter((k) => !one(args[k]) && !(args[k] && typeof args[k] === "object" && Object.keys(args[k] as object).length)).map(label);
/** A step whose sentence needs these values; without them there is none. */
function with_(keys: string[], action: string, say: (args: Args, look: Look) => Promise<Omit<Said, "action">> | Omit<Said, "action">): Say {
  return async (args, look) => {
    const missing = need(args, ...keys);
    if (missing.length) return { ask: "", action, unknown: `the ${missing.map((m) => m.toLowerCase()).join(" and the ")}` };
    return { action, ...(await say(args, look)) };
  };
}

/** Finds a map that has one of `keys` in what a reading tool gave back, however deep it is wrapped. */
function holding(v: unknown, keys: string[], depth = 0): Args | undefined {
  if (!v || typeof v !== "object" || depth > 4) return undefined;
  if (isMap(v) && keys.some((k) => v[k] !== undefined && v[k] !== null)) return v;
  for (const x of Object.values(v)) {
    const hit = holding(x, keys, depth + 1);
    if (hit) return hit;
  }
  return undefined;
}
/** The name that belongs to an id in a list a reading tool gave back. */
export function named(v: unknown, id: string, depth = 0): string {
  if (!v || typeof v !== "object" || depth > 5) return "";
  if (isMap(v) && [v.id, v.Id, v.ID, v.channel_id, v.customer_id, v.ContactID, v.contact_id].some((x) => one(x) === id)) {
    const n = [v.name, v.display_name, v.DisplayName, v.displayName, v.Name].map(one).find(Boolean);
    if (n) return n;
  }
  for (const x of Object.values(v)) {
    const hit = named(x, id, depth + 1);
    if (hit) return hit;
  }
  return "";
}

// --- Pulsar's records ---------------------------------------------------------------------------------------------

const WHO = ["customer_name", "customer", "supplier_name", "supplier", "party_name", "party", "employee_name", "employee", "lead_name", "student_name", "applicant_name", "applicant"];
const AMOUNT = ["grand_total", "paid_amount", "net_pay", "total_debit", "total_sanctioned_amount", "total_claimed_amount", "loan_amount", "amount", "total"];
const DUE = ["due_date", "valid_till", "delivery_date", "schedule_date"];
const DUE_WORD: Record<string, string> = { due_date: "Due on", valid_till: "Valid until", delivery_date: "For delivery on", schedule_date: "Needed by" };
const pick = (r: Args, keys: string[]) => keys.find((k) => one(r[k]) !== "");
const kindOf = (args: Args) => one(args.doctype).toLowerCase();

/** "for Sipho Nkosi, R2,450.00", from what the record says: short, because a card shows two lines of a question. */
function about(r: Args): string {
  const who = pick(r, WHO);
  const amount = pick(r, AMOUNT);
  const pays = one(r.payment_type) === "Pay" ? "to " : one(r.payment_type) === "Receive" ? "from " : "for ";
  return [
    who ? `${pays}${one(r[who])}` : "",
    amount ? money(r[amount], r.currency ?? r.paid_from_account_currency ?? r.company_currency) : "",
  ]
    .filter(Boolean)
    .join(", ");
}

const dueLine = (r: Args): string[] => {
  const due = pick(r, DUE);
  return due ? [`${DUE_WORD[due]} ${when(r[due])}`] : [];
};

/** "Make sales invoice INV-0142 final" or "Cancel ...", when that is what the step does to a record in Pulsar. */
export function finalStep(tool: string, args: Args): string | undefined {
  if (tool === "send_paper") {
    const asked = paperAsked(args);
    return asked && `Send ${asked.paper} ${asked.number} as its PDF`;
  }
  const what = `${kindOf(args)} ${one(args.name)}`;
  if (need(args, "doctype", "name").length) return undefined;
  if (tool === "pulsar_submit") return `Make ${what} final`;
  const status = tool === "pulsar_update" && isMap(args.fields) ? Number(args.fields.docstatus) : 0;
  return status === 1 ? `Make ${what} final` : status === 2 ? `Cancel ${what}` : undefined;
}

async function record(args: Args, look: Look): Promise<Args | undefined> {
  return holding(await look("pulsar_get", { area: args.area, doctype: args.doctype, name: args.name }), ["docstatus", "owner", "creation", ...WHO, ...AMOUNT]);
}

/** A tax invoice above R5,000 names the address of both: whose is not known. */
const addressWords = (f: PaperLook): string[] =>
  f.addressMissing ? [`${{ own: "Your business's address isn't on it", customer: "The customer's address isn't on it", both: "Your business's address and the customer's aren't on it" }[f.addressMissing]}, and a tax invoice above R5,000 needs it.`] : [];

const pulsarSubmit = with_(["doctype", "name"], "Make a Pulsar record final", async (args, look) => {
  const what = `${kindOf(args)} ${one(args.name)}`;
  const r = await record(args, look);
  if (!r) return { ask: "", unknown: `who ${what} is for and how much it is: I couldn't read it in Pulsar just now`, risky: true };
  const facts = about(r);
  const items = Array.isArray(r.items) ? (r.items as unknown[]).filter(isMap) : [];
  return {
    ask: `${finalStep("pulsar_submit", args)}${facts ? `: ${facts}` : ""}?`,
    more: [
      ...(facts ? [] : lines(Object.fromEntries(Object.entries(r).filter(([k, v]) => typeof v !== "object" && !["owner", "creation", "modified", "modified_by", "docstatus", "idx", "name", "doctype"].includes(k) && one(v)).slice(0, 12)))),
      ...dueLine(r),
      ...items.map((i) => `- ${[one(i.qty) ? `${one(i.qty)} x` : "", one(i.item_name) || one(i.item_code) || one(i.description)].filter(Boolean).join(" ")}${one(i.amount) ? `: ${money(i.amount, r.currency)}` : ""}`),
      ...lines(Object.fromEntries(["mode_of_payment", "paid_from", "paid_to", "reference_no"].filter((k) => one(r[k])).map((k) => [k, r[k]]))),
      "\nOnce it is final it can't be changed, only cancelled.",
    ],
    risky: true,
  };
});

const pulsarCreate = with_(["doctype", "fields"], "Make a new record in Pulsar", (args) => {
  const fields = isMap(args.fields) ? args.fields : {};
  const facts = about(fields);
  return { ask: `Make a new ${kindOf(args)} in Pulsar${facts ? ` ${facts}` : ""}?`, more: lines(fields, ["doctype"]), risky: Number(fields.docstatus) > 0, ...(Object.keys(fields).length ? {} : { unknown: "what goes into it" }) };
});

const pulsarUpdate = with_(["doctype", "name", "fields"], "Change a record in Pulsar", async (args, look) => {
  const fields = isMap(args.fields) ? args.fields : {};
  if (!Object.keys(fields).length) return { ask: "", unknown: "what would change" };
  const what = `${kindOf(args)} ${one(args.name)}`;
  const r = await record(args, look);
  // Changing this one field makes a record final or cancels it.
  const status = Number(fields.docstatus);
  if (status > 0 && !r) return { ask: "", unknown: `who ${what} is for and how much it is: I couldn't read it in Pulsar just now`, risky: true };
  const facts = r ? about(r) : "";
  const verb = finalStep("pulsar_update", args) ?? `Change ${what}`;
  return {
    ask: `${verb}${facts ? ` (${facts})` : ""}?`,
    more: Object.entries(fields).map(([k, v]) => {
      const old = r?.[k];
      return old !== undefined && old !== null && typeof old !== "object" && typeof v !== "object" ? `${label(k)}: ${value(v)} (now ${value(old)})` : `${label(k)}: ${value(v)}`;
    }),
    risky: status > 0,
  };
});

// --- Products -----------------------------------------------------------------------------------------------------

/** "R12.50 each", "R45.00 per kg". */
const perUnit = (price: number, unit: string, currency: string) => `${money(price, currency)}${/^nos$/i.test(unit) ? " each" : unit ? ` per ${unit.toLowerCase()}` : ""}`;

function productsSaid(f: ProductsLook): Omit<Said, "action"> {
  const per = (price: number, p: ProductLook) => perUnit(price, p.unit, f.currency);
  const cost = (p: ProductLook) => per(p.price, p);
  const [first] = f.products;
  const more: string[] = [];
  let ask: string;
  if (f.products.length === 1 && first) {
    const was = first.was;
    const price = !!was && was.price !== first.price;
    const name = !!was && was.title !== first.title;
    const cheaper = !!was && was.wholesale !== first.wholesale;
    const note = was ? first.note !== was.note : !!first.note;
    if (!was) ask = `Add the product ${quoted(first.title)} at ${cost(first)}?`;
    else if (price) ask = `Change the price of ${quoted(was.title)} from ${money(was.price, f.currency)} to ${cost(first)}?`;
    else if (name) ask = `Rename the product ${quoted(was.title)} to ${quoted(first.title)}?`;
    else if (cheaper && !first.wholesale) ask = `Take the wholesale price off ${quoted(was.title)}?`;
    else if (cheaper) ask = was.wholesale ? `Change the wholesale price of ${quoted(was.title)} from ${money(was.wholesale, f.currency)} to ${per(first.wholesale!, first)}?` : `Give ${quoted(was.title)} a wholesale price of ${per(first.wholesale!, first)}?`;
    else ask = `Change the note of the product ${quoted(was.title)}?`;
    if (was ? cheaper && (price || name) : first.wholesale) more.push(first.wholesale ? `Its wholesale price: ${per(first.wholesale, first)}${was?.wholesale ? ` (now ${money(was.wholesale, f.currency)})` : ""}.` : "Its wholesale price comes off.");
    if (price && name) more.push(`Its new name: ${quoted(first.title)}.`);
    if (note) more.push(`Its note: ${one(first.note)}`);
  } else {
    ask = f.what === "add" ? `Add ${count(f.products.length, "product")}?` : `Change ${count(f.products.length, "product")}?`;
    for (const p of f.products) {
      const was = p.was;
      const cheaper = p.wholesale === was?.wholesale ? "" : p.wholesale ? `wholesale ${per(p.wholesale, p)}${was?.wholesale ? ` (now ${money(was.wholesale, f.currency)})` : ""}` : "no wholesale price any more";
      const changes = was
        ? [was.price !== p.price ? `${cost(p)} (now ${money(was.price, f.currency)})` : "", cheaper, was.title !== p.title ? `new name ${quoted(p.title)}` : "", was.note !== p.note ? `note: ${one(p.note)}` : ""]
        : [cost(p), cheaper, one(p.note)];
      more.push(`- ${one((was ?? p).title)}: ${changes.filter(Boolean).join(", ")}`);
    }
  }
  if (f.business) more.push(`For ${one(f.business)}.`);
  if (f.beforeVat && f.products.some((p) => p.price !== p.was?.price || (p.wholesale && p.wholesale !== p.was?.wholesale))) more.push("VAT comes on top of these prices.");
  if (f.what === "change") more.push("Quotes and invoices you have already stay as they are.");
  return { ask, more, risky: true, ...(f.products.length > 1 ? { brings: f.products.map((p) => one((p.was ?? p).title)).join(", ") } : {}) };
}

// --- Sales --------------------------------------------------------------------------------------------------------

const many = (l: Sale["lines"][number]) => `${l.qty} ${/^nos$/i.test(l.unit) ? "x" : l.unit.toLowerCase()} ${one(l.title)}`;
const HOW = { cash: "cash", bank: "by card or EFT", later: "still to be paid" } as const;
/** "3 x Spring water 1.5 L, R30.00 cash", and on a part payment "..., R120.00 with R50.00 of it paid cash". */
const saleLine = (s: Sale, currency: string) =>
  `${s.lines.length === 1 ? many(s.lines[0]!) : count(s.lines.length, "product")}${saleEnd(s, currency)}`;
/** To whom, for how much and how it was paid. */
const saleEnd = (s: Sale, currency: string) =>
  `${s.customer ? ` to ${one(s.customer)}` : ""}, ${money(s.total, currency)} ${partly(s) ? `with ${money(s.total - s.owed, currency)} of it paid ${HOW[s.paid]}` : HOW[s.paid]}`;
const partly = (s: Sale) => s.paid !== "later" && s.owed > 0;

/** "R70.00 cash from Sipho's Spaza". */
const paidBy = (m: Money, currency: string) => `${money(m.amount, currency)} ${HOW[m.paid]} from ${one(m.customer)}`;

function paymentSaid(f: SaleLook): Omit<Said, "action"> {
  const back = !!f.paymentWas;
  const m = (f.payment ?? f.paymentWas)!;
  const what = (x: Money["for"][number]) => (x.sale ? `${one(x.what)}, sold on ${when(x.day)}` : "what they owed before Sticks");
  const only = m.for.length === 1 ? m.for[0]! : undefined;
  const more = only ? [`For ${what(only)}.`] : m.for.map((x) => `- ${money(x.amount, f.currency)} for ${what(x)}`);
  if (m.day !== f.today) more.push(`Paid on ${when(m.day)}.`);
  if (back) more.push("It is owed again. The payment stays in your books as cancelled.");
  else more.push(m.left ? `${one(m.customer)} still owes ${money(m.left, f.currency)} after this.` : `${one(m.customer)} owes nothing after this.`);
  if (f.business) more.push(`In the books of ${one(f.business)}.`);
  return { ask: back ? `Take back the payment of ${paidBy(m, f.currency)}?` : `Write down that ${one(m.customer)} paid ${money(m.amount, f.currency)} ${HOW[m.paid]}?`, more, risky: true };
}

/** Several sales, each on a line with its day, and what they come to. */
function salesSaid(f: SaleLook, sales: Sale[]): Omit<Said, "action"> {
  const days = [...new Set(sales.map((s) => s.day))].sort();
  const oneDay = days.length === 1;
  const whole = (s: Sale) => `${s.lines.map(many).join(", ")}${saleEnd(s, f.currency)}${s.wholesale ? ", wholesale" : ""}`;
  const before = (s: Sale, was: Sale | undefined) => (f.what === "correct" && was ? `. It was ${was.day === s.day ? "" : `on ${when(was.day)}, `}${whole(was)}` : "");
  const more = sales.map((s, n) => `- ${oneDay ? "" : `${when(s.day)}: `}${whole(s)}${before(s, f.were?.[n])}`);
  if (oneDay && days[0] !== f.today) more.push(`All sold on ${when(days[0])}.`);
  const vat = sales.reduce((sum, s) => sum + Math.round(s.vat * 100), 0) / 100;
  if (vat) more.push(`VAT of ${money(vat, f.currency)} is in it.`);
  if (atNormal(sales)) more.push(atNormal(sales));
  const fresh = [...new Set(sales.filter((s) => s.newCustomer).map((s) => one(s.customer)))];
  if (fresh.length) more.push(`${people(fresh)} ${fresh.length === 1 ? "is" : "are"} new among your customers.`);
  const left = sales.filter((s) => s.stockLeftAlone).length;
  if (left) more.push(`Your stock count holds fewer than that, so your stock stays as it is for ${left === sales.length ? "these" : `${left} of them`}.`);
  if (f.what === "take_back") {
    const owed = sales.filter((s) => s.paid === "later").length;
    more.push(`${owed === sales.length ? "Nobody owes it any more." : `The money comes off what you received${owed ? ", and what was still owed isn't owed any more" : ""}.`} They stay in your books as cancelled.`);
  }
  if (f.business) more.push(`In the books of ${one(f.business)}.`);
  const brings = oneDay ? when(days[0]) : `${when(days[0])} to ${when(days.at(-1))}`;
  return { ask: `${{ add: "Write down", correct: "Correct", take_back: "Take back", payment: "" }[f.what]} ${count(sales.length, "sale")}, ${money(together(sales), f.currency)} together?`, more, risky: true, brings };
}

function saleSaid(f: SaleLook): Omit<Said, "action"> {
  if (f.sales ?? f.were) return salesSaid(f, (f.sales ?? f.were)!);
  if (f.payment || f.paymentWas) return paymentSaid(f);
  const s = (f.sold ?? f.was)!;
  const was = f.was ? saleLine(f.was, f.currency) : "";
  const more: string[] = [];
  const ask = f.what === "add" ? `Write down ${saleLine(s, f.currency)}?` : f.what === "correct" ? `Correct the sale to ${saleLine(s, f.currency)}?` : `Take back the sale of ${was}?`;
  if (s.lines.length > 1) more.push(...s.lines.map((l) => `- ${many(l)}: ${money(l.amount, f.currency)}`));
  if (f.what === "correct") more.push(`It was ${was}.`);
  if (s.day !== f.today) more.push(`Sold on ${when(s.day)}.`);
  if (f.what !== "take_back" && partly(s)) more.push(`${one(s.customer)} still owes ${money(s.owed, f.currency)}.`);
  if (s.vat) more.push(`VAT of ${money(s.vat, f.currency)} is in it.`);
  if (f.what === "take_back") more.push(s.paid === "later" ? "Nobody owes it any more. It stays in your books as cancelled." : "The money comes off what you received. It stays in your books as cancelled.");
  if (f.what !== "take_back" && s.wholesale) more.push("At your wholesale prices.");
  if (f.what !== "take_back" && atNormal([s])) more.push(atNormal([s]));
  if (s.newCustomer) more.push(`${one(s.customer)} is new among your customers.`);
  if (s.stockLeftAlone) more.push("Your stock count holds fewer than that, so your stock stays as it is.");
  if (f.business) more.push(`In the books of ${one(f.business)}.`);
  return { ask, more, risky: true, ...(s.lines.length > 1 ? { brings: s.lines.map(many).join(", ") } : {}) };
}

// --- Mail, calendars, messages -------------------------------------------------------------------------------------

/** An email that goes out: to whom in the question, every word of it under it. */
const mail = (from: string): Say =>
  with_(["to"], "Send an email", (args) => {
    const body = args.body ?? args.text;
    const files = list(args.attachments);
    if (!one(args.subject) && !one(body)) return { ask: "", unknown: "what the email says", risky: true };
    return {
      ask: `Send this email to ${people(list(args.to))}${list(args.cc).length ? `, with a copy to ${people(list(args.cc))}` : ""}${from}?`,
      own: { subject: "subject", body: args.body === undefined ? "text" : "body" },
      more: [`Subject: ${one(args.subject) || "(none)"}`, ...(one(args.from) ? [`From: ${one(args.from)}`] : []), ...(files.length ? [`Files: ${files.join(", ")}`] : []), `\n${typeof body === "string" ? body.trim() : value(body)}`],
      risky: true,
    };
  });

const FROM = ["from", "From", "sender"];
const sender = async (look: Look, tool: string, args: Args) => {
  const m = holding(await look(tool, args), FROM);
  const f = m && FROM.map((k) => m[k]).find((x) => x !== undefined);
  return isMap(f) ? one(f.email) || one(f.address) || one(f.name) : one(f);
};
const WHOSE_MAIL = "whose emails these are: I couldn't read the one you picked just now";

const event = (where: string, name: string): Say =>
  with_([name, "start", "end"], "Put an event in your calendar", (args) => {
    const guests = list(args.attendees);
    const start = when(args.start);
    const end = when(args.end);
    const [day, time] = start.split(" at ");
    return {
      ask: `Put ${quoted(args[name])} in your ${where} on ${time ? `${day} from ${time}` : start} to ${end.startsWith(`${day} at `) ? end.slice(day!.length + 4) : end}${guests.length ? `, and invite ${people(guests)}` : ""}?`,
      more: [...(one(args.description ?? args.body) ? [`What it says: ${String(args.description ?? args.body).trim()}`] : []), ...(guests.length ? [] : ["Nobody is invited."])],
      risky: guests.length > 0,
    };
  });

/** An invoice in another bookkeeping app. Its lines are shown as they are given; nothing is added up here. */
const invoiceIn = (app: string, who: string, price: string, customers?: string): Say =>
  with_([who, "lines"], `Make an invoice in ${app}`, async (args, look) => {
    const id = one(args[who]);
    const name = customers ? named(await look(customers, { limit: 100 }), id) : "";
    const rows = (Array.isArray(args.lines) ? args.lines : []).filter(isMap);
    if (!rows.length) return { ask: "", unknown: "what is on the invoice" };
    const more = [...rows.map((l) => `- ${one(l.quantity) ? `${one(l.quantity)} x ` : ""}${one(l.description) || "(no description)"}: ${money(l[price], "")}`), ...lines(args, [who, "lines"])];
    if (!name) return { ask: "", unknown: `which customer it is for: ${app} only gives me the number ${id}`, more };
    return { ask: `Make an invoice in ${app} for ${name}?`, more };
  });

const customerIn = (app: string, name: string): Say => with_([name], `Add a customer in ${app}`, (args) => ({ ask: `Add ${one(args[name])} as a customer in ${app}?`, more: lines(args, [name]) }));

const channel = async (look: Look, args: Args) => named(await look("slack_list_channels", { limit: 200 }), one(args.channel_id));

const repoOf = (a: Args) => `${one(a.owner)}/${one(a.repo)}`;

/** One sentence for each step that asks first. ask-words.test.ts fails when a step has none. */
export const SAY: Record<string, Say> = {
  // A teammate's setup (teammate-brief.ts): the change says what is new and what goes, and a look says that it is only one.
  set_child_instructions: async (args, look) => {
    const now = await look("teammate_brief", { id: args.botId });
    const name = one(args.botName) || (isMap(now) ? one(now.name) : "");
    const words = briefLines(isMap(now) && typeof now.instructions === "string" ? now.instructions : undefined, String(args.instructions ?? ""));
    const more = [...(typeof args.description === "string" ? jobLines(String(args.previousDescription ?? ""), args.description) : []), ...words];
    return { ask: `Change what ${name || "this Stick"} does?`, action: "Change what a Stick does", more };
  },
  list_fleet: async (args, look) => {
    const now = one(args.bot_id) ? await look("teammate_brief", { id: args.bot_id }) : undefined;
    return { ask: `May I look at how ${isMap(now) && one(now.name) ? one(now.name) : one(args.bot_id) ? "another Stick" : "your Sticks"} ${one(args.bot_id) ? "is" : "are"} set up?`, action: "Look at how a Stick is set up", more: ["I only read it. Nothing changes."] };
  },
  schedule_list: async (args, look) => {
    const now = one(args.bot_id) ? await look("teammate_brief", { id: args.bot_id }) : undefined;
    const name = one(args.bot_name) || (isMap(now) ? one(now.name) : "");
    return { ask: `May I look at the scheduled tasks of ${name || "another Stick"}?`, action: "Look at a Stick's scheduled tasks", more: ["I only read them. Nothing changes."] };
  },
  pulsar_submit: pulsarSubmit,
  pulsar_create: pulsarCreate,
  pulsar_update: pulsarUpdate,
  set_vat_number: (args) =>
    one(args.vat_number)
      ? {
          ask: `Set the business's VAT number to ${one(args.vat_number)}?`,
          action: "Set the VAT number",
          more: [one(args.vat_from) ? `It counts from ${when(args.vat_from)}. Quotes and invoices of an earlier day have no VAT.` : "From then on the business charges VAT."],
        }
      : {
          ask: "Take the business's VAT number away?",
          action: "Take the VAT number away",
          more: [
            one(args.vat_until)
              ? `Its last day was ${when(args.vat_until)}. Quotes and invoices of a later day have no VAT, those of up to that day keep it.`
              : "From today on the business charges no VAT. Quotes and invoices of before today keep theirs.",
          ],
        },
  // What goes with each project stands on the card. One that the books name stays, and the card says that before the yes.
  delete_project: with_(["projects"], "Delete projects", async (a, look) => {
    const found = (await look("projects_look", { projects: a.projects })) as ClearingAnswer | undefined;
    if (!found) return { ask: "", unknown: "which projects they are: I couldn't read them just now", risky: true };
    const wrong = unfound(found);
    if (wrong) return { ask: "", unknown: `which project you mean: ${wrong}`, risky: true };
    const go = found.projects.filter((p) => !p.in_books);
    const stay = found.projects.filter((p) => p.in_books);
    const kept = stay.map((p) => `${one(p.title)} stays, because an invoice, a payment or a time sheet names it. I can archive it instead.`);
    if (!go.length) return { ask: "", unknown: "how to delete what your books name", more: kept, risky: true };
    const along = (p: { tasks: number; files: number }) => [p.tasks ? count(p.tasks, "task") : "", p.files ? count(p.files, "file") : ""].filter(Boolean).join(" and ");
    return {
      ask: go.length === 1 ? `Delete the project ${quoted(go[0]!.title)} for good?` : `Delete ${count(go.length, "project")} for good?`,
      more: [
        ...(go.length === 1 ? (along(go[0]!) ? [`Its ${along(go[0]!)} ${go[0]!.tasks + go[0]!.files === 1 ? "goes" : "go"} with it.`] : []) : go.map((p) => `- ${one(p.title)}${along(p) ? `, with its ${along(p)}` : ""}`)),
        go.length === 1 ? "You can't bring it back." : "You can't bring them back.",
        ...kept,
      ],
      ...(go.length > 1 ? { brings: go.map((p) => one(p.title)).join(", ") } : {}),
      recommend: false,
      risky: true,
    };
  }),
  // The address, the customer and the amount are what Pulsar would send now; as-shown.ts holds the yes to them.
  send_paper: with_(["paper", "number"], "Send a quote or an invoice", async (a, look) => {
    const found = (await look("paper_look", a)) as PaperLook | { problem: string } | undefined;
    if (!found || "problem" in found) return { ask: "", unknown: found ? `how to send it: ${one(found.problem).replace(/\.$/, "")}` : "whom it goes to and how much it is: I couldn't read it just now", risky: true };
    return {
      ask: `${finalStep("send_paper", a)}: ${[found.customer ? `for ${one(found.customer)}` : "", money(found.amount, found.currency), `to ${found.to}`].filter(Boolean).join(", ")}?`,
      more: ["They get an email with the PDF, in your business's own look.", ...(found.address ? [`This address goes on it, and stays with the customer: ${found.address.split("\n").map(one).join(", ")}.`] : []), ...addressWords(found), ...(found.draft ? ["It is a draft now. Sending makes it final: then it can't be changed, only cancelled."] : [])],
      risky: true,
    };
  }),
  // What is called what and costs how much, now and then, as Pulsar would save it (save-products.ts).
  save_products: with_(["what", "products"], "Add or change products", async (a, look) => {
    const found = (await look("products_look", a)) as ProductsLook | { problem: string } | undefined;
    if (!found || "problem" in found) return { ask: "", unknown: found ? `how to save it: ${one(found.problem).replace(/\.$/, "")}` : "which products these are and what they cost: I couldn't read it just now", risky: true };
    return productsSaid(found);
  }),
  // What the books would say, worked out by Pulsar and undone again (record-sale.ts).
  record_sale: with_([], "Write down a sale", async (a, look) => {
    const found = (await look("sale_look", a)) as SaleLook | { problem: string } | undefined;
    if (!found || "problem" in found) return { ask: "", unknown: found ? `how to write it down: ${one(found.problem).replace(/\.$/, "")}` : "what it comes to: I couldn't work it out in your books just now", risky: true };
    return saleSaid(found);
  }),
  business_plan_save: with_(["answers"], "Save your business plan", (a) => {
    const answers = (Array.isArray(a.answers) ? a.answers : []).filter(isMap);
    return { ask: "Save these answers as your business plan?", max: MAX_PLAN, ...(answers.length ? { more: answers.map((x) => `${label(one(x.key))}: ${value(x.answer)}`) } : { unknown: "which answers" }) };
  }),

  email_send: mail(""),
  gmail_send: mail(" from your Gmail"),
  m365_send_mail: mail(" from your Outlook"),
  send_email: mail(" from my own address"),
  email_move: with_(["uids", "to_folder"], "Move emails", (a) => ({ ask: `Move ${count(list(a.uids).length, "email")} from ${one(a.folder) || "your inbox"} to ${one(a.to_folder)}?`, more: ["Nothing is deleted."] })),
  gmail_sort: with_(["message_ids"], "Sort emails", (a) => {
    const does = [one(a.label) ? `add the label ${quoted(a.label)}` : "", a.archive === true ? "take them out of your inbox" : "", a.mark_read === true ? "mark them as read" : ""].filter(Boolean);
    return does.length ? { ask: `Sort ${count(list(a.message_ids).length, "email")} in your Gmail: ${people(does)}?`, more: ["Nothing is deleted."] } : { ask: "", unknown: "what to do with those emails" };
  }),
  email_unsubscribe: with_(["uid"], "Unsubscribe from a mailing list", async (a, look) => {
    const from = await sender(look, "email_read", { uid: a.uid, ...(one(a.folder) ? { folder: a.folder } : {}) });
    return from ? { ask: `Unsubscribe you from the emails of ${from}?` } : { ask: "", unknown: WHOSE_MAIL };
  }),
  gmail_unsubscribe: with_(["message_id"], "Unsubscribe from a mailing list", async (a, look) => {
    const from = await sender(look, "gmail_read", { message_id: a.message_id });
    return from ? { ask: `Unsubscribe you from the emails of ${from}${a.archive_all === true ? ", and take their emails out of your inbox" : ""}?` } : { ask: "", unknown: WHOSE_MAIL };
  }),
  email_undo_unsubscribe: with_(["sender"], "Take a sender off the unsubscribed list", (a) => ({ ask: `Take ${one(a.sender)} off the list of senders you unsubscribed from?` })),
  gmail_undo_unsubscribe: with_(["message_id"], "Take a sender off the unsubscribed list", async (a, look) => {
    const from = await sender(look, "gmail_read", { message_id: a.message_id });
    return from ? { ask: `Take ${from} off the list of senders you unsubscribed from?` } : { ask: "", unknown: WHOSE_MAIL };
  }),
  delete_email: with_(["ids"], "Delete emails", async (a, look) => {
    const ids = list(a.ids);
    const found = await look("own_emails", { ids });
    const mails = (Array.isArray(found) ? found : []).filter(isMap);
    if (mails.length < ids.length) return { ask: "", unknown: "which emails they are: I couldn't read them just now", risky: true };
    return { ask: `Delete ${count(ids.length, "email")} from my own mailbox for good?`, more: mails.map((m) => `- ${one(m.subject) || "(no subject)"}, from ${one(m.from)}`), risky: true };
  }),
  claim_email_address: with_(["name"], "Take an email address", (a) => ({ ask: `Take the email address ${one(a.name)} as mine? It can't be changed later.` })),

  calendar_create_event: event("Google calendar", "summary"),
  m365_create_event: event("Outlook calendar", "subject"),
  gdrive_create_folder: with_(["name"], "Make a folder in Google Drive", (a) => ({ ask: `Make a folder called ${quoted(a.name)} in your Google Drive?`, more: one(a.parent_id) ? ["It goes inside another folder."] : [] })),
  gdrive_create_text_file: with_(["name", "content"], "Save a file in Google Drive", (a) => ({ ask: `Save the file ${quoted(a.name)} in your Google Drive?`, more: [`\n${String(a.content).trim()}`] })),

  slack_post_message: with_(["channel_id", "text"], "Post a message on Slack", async (a, look) => {
    const c = await channel(look, a);
    return c ? { ask: `Post this in #${c.replace(/^#/, "")} on Slack?`, more: [`\n${String(a.text).trim()}`], own: { body: "text" }, risky: true } : { ask: "", unknown: "which Slack channel it goes to", risky: true };
  }),
  slack_reply_thread: with_(["channel_id", "text"], "Reply on Slack", async (a, look) => {
    const c = await channel(look, a);
    return c ? { ask: `Send this reply in #${c.replace(/^#/, "")} on Slack?`, more: [`\n${String(a.text).trim()}`], own: { body: "text" }, risky: true } : { ask: "", unknown: "which Slack channel it goes to", risky: true };
  }),
  // The profile is read live, so the question names the person LinkedIn will show, and a picture has to stand in this chat.
  // LinkedIn wants people to be able to change words that were written for them, so those stand on the card as a draft.
  linkedin_post: with_(["profile", "text"], "Post on LinkedIn", async (a, look) => {
    const me = holding(await look("linkedin_profile", {}), ["name"]);
    const name = me && one(me.profile) === one(a.profile) ? one(me.name).slice(0, 100) : "";
    if (!name) return { ask: "", unknown: "whose LinkedIn profile it goes on: I couldn't read that just now", risky: true };
    const seen = one(a.visibility);
    if (seen && seen !== "everyone" && seen !== "connections") return { ask: "", unknown: "who could see it", risky: true };
    const found = a.picture === undefined ? undefined : holding(await look("chat_picture", { id: a.picture }), ["mimeType"]);
    if (a.picture !== undefined && !found) return { ask: "", unknown: "which picture goes with it: I couldn't find it in this chat", risky: true };
    return {
      ask: `Post this on ${name}'s LinkedIn profile, for ${seen === "connections" ? "your connections only" : "everyone"} to see?`,
      more: found ? [`The picture ${quoted(found.name)} from this chat goes with it.`] : [],
      brings: one(String(a.text).trim().split("\n")[0]),
      post: "text",
      ...(found ? { picture: { artifactId: one(found.id), name: one(found.name).slice(0, 200) } } : {}),
      recommend: false,
      risky: true,
    };
  }),
  whatsapp_send_text: with_(["to", "text"], "Send a WhatsApp message", (a) => ({ ask: `Send this WhatsApp message to +${one(a.to).replace(/^\+/, "")}?`, more: [`\n${String(a.text).trim()}`], own: { body: "text" }, risky: true })),
  whatsapp_send_template: with_(["to", "template"], "Send a WhatsApp message", (a) => ({
    ask: `Send the ready-made WhatsApp message ${quoted(a.template)} to +${one(a.to).replace(/^\+/, "")}?`,
    more: [...(list(a.variables).length ? [`Filled in with: ${(a.variables as unknown[]).map(one).join(", ")}`] : []), "Its fixed words are the ones WhatsApp approved for your business; I can't show them here."],
    risky: true,
  })),
  whatsapp_send_file: with_(["to", "link"], "Send a file by WhatsApp", (a) => ({
    ask: `Send ${one(a.filename) ? `the file ${quoted(a.filename)}` : "a file"} by WhatsApp to +${one(a.to).replace(/^\+/, "")}?`,
    more: [`The file: ${one(a.link)}`, ...(one(a.caption) ? [`With it: ${String(a.caption).trim()}`] : [])],
    risky: true,
  })),

  qbo_create_customer: customerIn("QuickBooks", "display_name"),
  sage_create_customer: customerIn("Sage", "name"),
  qbo_create_invoice: invoiceIn("QuickBooks", "customer_id", "amount", "qbo_list_customers"),
  sage_create_invoice: invoiceIn("Sage", "customer_id", "unit_price", "sage_list_customers"),
  xero_create_invoice: invoiceIn("Xero", "contact_id", "unit_amount", "xero_list_invoices"),

  github_write_file: with_(["repo", "path", "content"], "Save a file on GitHub", (a) => ({ ask: `Save the file ${one(a.path)} in ${repoOf(a)} on GitHub?`, more: [...(one(a.branch) ? [`Branch: ${one(a.branch)}`] : []), `Why: ${one(a.message)}`, `\n${String(a.content).trim()}`] })),
  github_create_issue: with_(["repo", "title"], "Open an issue on GitHub", (a) => ({ ask: `Open the issue ${quoted(a.title)} in ${repoOf(a)} on GitHub?`, more: one(a.body) ? [`\n${String(a.body).trim()}`] : [] })),
  github_comment_on_issue: with_(["repo", "issue_number", "body"], "Comment on GitHub", (a) => ({ ask: `Post this comment on number ${one(a.issue_number)} in ${repoOf(a)} on GitHub?`, more: [`\n${String(a.body).trim()}`] })),
  github_create_branch: with_(["repo", "branch"], "Start a coding job on GitHub", (a) => ({ ask: `Start a coding job in ${repoOf(a)} on GitHub, on a new branch called ${one(a.branch)}?`, more: lines(a, ["owner", "repo", "branch"]) })),
  github_create_pull_request: with_(["repo", "title", "head", "base"], "Open a pull request on GitHub", (a) => ({ ask: `Open the pull request ${quoted(a.title)} in ${repoOf(a)} on GitHub?`, more: [`From ${one(a.head)} into ${one(a.base)}`, ...(one(a.body) ? [`\n${String(a.body).trim()}`] : [])] })),
  github_merge_pull_request: with_(["repo", "pull_number"], "Merge a pull request on GitHub", async (a, look) => {
    const pr = holding(await look("github_get_pull_request", { owner: a.owner, repo: a.repo, pull_number: a.pull_number }), ["title"]);
    return pr ? { ask: `Merge pull request ${one(a.pull_number)}, ${quoted(pr.title)}, in ${repoOf(a)} on GitHub?`, more: isMap(pr.base) && one(pr.base.ref) ? [`Into ${one(pr.base.ref)}`] : [], risky: true } : { ask: "", unknown: `what pull request ${one(a.pull_number)} in ${repoOf(a)} changes`, risky: true };
  }),

  place_call: with_(["to", "goal"], "Make a phone call", (a) => ({ ask: `Phone ${one(a.name) ? `${one(a.name)} on ` : ""}${one(a.to)}?`, more: [`Why: ${String(a.goal).trim()}`, ...lines(a, ["to", "name", "goal"])], risky: true })),
  send_mac_message: with_(["to"], "Send a message from your Mac", (a) => ({ ask: `Send this message from your Mac to ${people(list(a.to))}?`, more: lines(a, ["to"]), risky: true })),
  archive_bot: (a) => (one(a.confirm_name ?? a.confirmName) ? { ask: `Archive the Stick ${one(a.confirm_name ?? a.confirmName)}?`, action: "Archive a Stick", more: ["It stops working until you bring it back."], risky: true } : { ask: "", action: "Archive a Stick", unknown: "which Stick", risky: true }),
  generate_image: with_(["prompt"], "Make a picture", (a) => ({ ask: "Make a picture? It uses credits.", more: [`Of: ${String(a.prompt).trim()}`] })),
  generate_video: with_(["prompt"], "Make a video", (a) => ({ ask: "Make a video? It uses credits.", more: [`Of: ${String(a.prompt).trim()}`] })),
  service_call: with_(["service"], "Use a paid service", (a) => ({ ask: `Use the paid service ${one(a.service)}${one(a.max_cost_usd) ? `, for at most ${money(a.max_cost_usd, "USD")}` : ""}?`, more: lines(a, ["service", "max_cost_usd"]), ...(one(a.max_cost_usd) ? {} : { unknown: "what it may cost at most" }), risky: true })),
  shell: with_(["command"], "Run a command on my computer", (a) => ({ ask: "Run this on my own computer?", more: [`\n${String(a.command).trim()}`] })),
  user_computer_shell: with_(["command"], "Run a command on your computer", (a) => ({ ask: "Run this on your computer?", more: [`\n${String(a.command).trim()}`, ...lines(a, ["command"])] })),
  forget_secret: with_(["name"], "Forget a saved password or key", (a) => ({ ask: `Forget the saved password or key called ${quoted(a.name)}?`, risky: true })),
  remove_mcp_server: with_(["name"], "Disconnect an app", (a) => ({ ask: `Disconnect ${one(a.name)}?`, risky: true })),
  remember: (a) => {
    const until = (n: Args) => (one(n.until) ? ` (until ${when(n.until)})` : "");
    const notes = (Array.isArray(a.operations) ? a.operations : []).filter(isMap);
    const more = notes.map((n) => (n.action === "remove" ? `- No longer: ${one(n.old_text)}` : n.action === "replace" ? `- ${one(n.content)}${until(n)}\n  In place of: ${one(n.old_text)}` : `- ${one(n.content)}${until(n)}`));
    const where = a.shared === true ? "the notes that the Sticks share" : "my notes";
    return { ask: `Keep this in ${where}?`, action: a.shared === true ? "Keep a note for all Sticks" : "Keep a note", more, ...(notes.length ? {} : { unknown: "what I would note" }) };
  },
  save_memory: with_(["content"], "Keep a note", (a) => ({ ask: "Keep this in my notes?", more: [`- ${one(a.content)}`] })),
  forget_memory: with_(["reason"], "Forget something I remember", (a) => ({ ask: `Forget something I remember for good: ${one(a.reason)}?`, risky: true })),
  skill_delete: (a) => ({ ask: `Delete the skill ${quoted(a.name)} for good?`, action: "Delete a skill", ...(one(a.name) ? {} : { unknown: "which skill" }), risky: true }),
  delete_shared_memory: with_(["path"], "Delete a shared note", (a) => ({ ask: `Delete the note ${quoted(a.path)} that the Sticks share?`, risky: true })),
};

// --- Web pages --------------------------------------------------------------------------------------------------------

/** What stands in a field; more than this isn't sent along by the page, so it isn't known whole. */
const PAGE_VALUE = 2_000;
/** A press in a web page of the Stick's own browser (web-steps.ts): which button, where, and what is filled in there. */
function webStep(step: Args, args: Args): Said {
  const presses = (Array.isArray(step.presses) ? step.presses : []).filter(isMap);
  const filled = (Array.isArray(step.filled) ? step.filled : []).filter(isMap);
  const typed = new Set((Array.isArray(args.actions) ? args.actions : []).filter(isMap).map((a) => String(a.text ?? "").trim()));
  const by = (does: string) => presses.filter((p) => p.does === does).map((p) => quoted(p.name));
  const does = [
    by("attach").length ? `put the file ${people(by("attach"))} on the page` : "",
    by("enter").length ? `press Enter in ${people(by("enter"))}` : "",
    by("switch").length ? `switch ${people(by("switch"))}` : "",
    by("press").length ? `press ${people(by("press"))}` : "",
  ].filter(Boolean);
  const where = one(step.site);
  const base = { action: `Press something on ${where || "a web page"}`, risky: true };
  const more = [
    `The page: ${one(step.title) || one(step.url)}`,
    ...(filled.length ? [`\nFilled in there:`, ...filled.map((f) => `${one(f.name)}: ${String(f.value ?? "").trim()}`)] : []),
    "\nThe page itself chose these names. I can't see what a press does before it is done.",
  ];
  if (!presses.length || !where) return { ...base, ask: "", unknown: "what would be pressed" };
  if (presses.some((p) => !one(p.name))) return { ...base, ask: "", more, unknown: `what I would press on ${where}: it has no name on the page` };
  const cut = filled.find((f) => String(f.value ?? "").length >= PAGE_VALUE && !typed.has(String(f.value).trim()));
  if (cut) return { ...base, ask: "", more, unknown: `everything that stands in ${quoted(cut.name)}: it is longer than I can read there` };
  const ask = people(does);
  return { ...base, ask: `${ask.charAt(0).toUpperCase()}${ask.slice(1)} on ${where}?`, more };
}

// --- Steps of apps we didn't write ----------------------------------------------------------------------------------

/** Sends, pays, deletes or submits, read from a step's name. */
const RISKY = /(^|[^a-z])(send|sends|reply|forward|post|publish|tweet|message|invite|share|pay|payment|payout|charge|refund|transfer|buy|purchase|order|checkout|book|subscribe|delete|remove|destroy|erase|purge|wipe|drop|revoke|cancel|void|archive|submit|approve|finali[sz]e|sign|merge|deploy|release)([^a-z]|$)/;
export const riskyName = (name: string) => RISKY.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase());

/** Upstream's words without "Allow" in front: the app and the step, never the tool's own spelling. */
const sticks = (text: string) => text.replace(/\bbots?\b/gi, (b) => (b.toLowerCase() === "bot" ? "Stick" : "Sticks"));
const upstreamStep = (text: string) => text.replace(/^Allow\s+/, "").replace(/\?$/, "").replace(/\s*→\s*/g, " to ").replace(/\bbots?\b/g, (b) => (b === "bot" ? "Stick" : "Sticks")).trim();

// --- Rules ------------------------------------------------------------------------------------------------------------

/** What a rule is about, where the step's own name doesn't say enough or two steps share one. */
const RULE_WORDS: Record<string, string> = {
  set_vat_number: "Change the VAT number",
  gmail_send: "Send an email from your Gmail",
  m365_send_mail: "Send an email from your Outlook",
  email_send: "Send an email from your mailbox",
  send_email: "Send an email from a Stick's own address",
  gmail_unsubscribe: "Unsubscribe you in your Gmail",
  calendar_create_event: "Put an event in your Google calendar",
  m365_create_event: "Put an event in your Outlook calendar",
  whatsapp_send_template: "Send a ready-made WhatsApp message",
  shell: "Run a command on a Stick's own computer",
  forget_memory: "Forget something a Stick remembers",
};
/** A rule in plain words, for its card and for the list of rules in the app. Never the tool's own spelling. */
export async function ruleWords(kind: string, value: string): Promise<string> {
  if (kind === "site") return `The website ${value}`;
  if (kind === "tool" && Object.hasOwn(RULE_WORDS, value)) return RULE_WORDS[value]!;
  if (kind === "tool" && Object.hasOwn(SAY, value)) return (await SAY[value]!({}, async () => undefined)).action;
  return sticks(approvalRuleLabel({ effect: "deny", matchKind: kind, matchValue: value } as Parameters<typeof approvalRuleLabel>[0]));
}

/** The words for a list of rules, in its order; "" for one that isn't a rule. */
export const wordsForRules = (rules: unknown): Promise<string[]> =>
  Promise.all((Array.isArray(rules) ? rules.slice(0, 500) : []).map(async (r) => (isMap(r) && one(r.kind) && one(r.value) ? ruleWords(one(r.kind), one(r.value)) : "")));

const RULE_KIND: Record<string, string> = {
  ask: "Your Sticks ask you first",
  allow: "Your Sticks go ahead without asking",
  block: "Your Sticks never do this",
  remove: "No rule any more, your setting decides",
};
const RULE_NOW: Record<string, string> = { always_allow: "they go ahead without asking", require_approval: "they ask you first", deny: "they never do this" };
/** The card that offers a rule (Ray 2026-12-23). An app that knows `rule` draws its own heading over `about`. */
async function ruleOffer(a: Asked): Promise<AskWords> {
  const rule = { change: one(a.args.change), kind: one(a.args.matchKind), value: one(a.args.matchValue) };
  const words = await ruleWords(rule.kind, rule.value);
  const about = `${RULE_KIND[rule.change] ?? "A rule for your Sticks"}: ${words}`;
  const drop = rule.change === "remove";
  const now = (Array.isArray(a.args.shown) ? a.args.shown : []).filter(isMap).map((r) => RULE_NOW[one(r.effect)]).find(Boolean);
  const why = /^Why: (.+)$/m.exec(a.detail)?.[1];
  const more = [
    now ? `Your rule now: ${now}.` : "",
    rule.kind === "site" ? "This is for reading the website and paying on it, not for pages a Stick opens in its browser." : "",
    isMap(a.args.target) && a.args.target.scope === "account" ? "It is for your Sticks in every business that follows your own approvals." : "",
    why ? `Why: ${why}` : "",
  ].filter(Boolean);
  return {
    text: [`${drop ? "Remove" : "Add"} this rule? ${RULE_KIND[rule.change] ?? "A rule for your Sticks"}: ${lower(words)}.`, more.join("\n")].filter(Boolean).join("\n\n"),
    about,
    action: `${drop ? "Remove" : "Add"} a rule`,
    yes: true,
    rule,
    labels: drop ? { allow: "Remove rule", deny: "Keep it" } : { allow: "Add rule", deny: "Don't add" },
  };
}

/** Upstream's word that its own checker couldn't run ("Checker failed."). It is about us, not about the step, so no card says it. */
const CHECKER_BROKE = /^Checker [a-z ]+\.$/;
/** Code has no place on a card (Ray 2027-01-02): a value that upstream wrote as JSON is said in words, with nothing left out. */
function inWords(line: string, args: Args): string {
  const at = /^(?:([^:{["]{1,60}): )?([[{]\s*["[{\]}\d-].*)$/s.exec(line.trim());
  if (!at) return line;
  const name = at[1];
  let read: unknown;
  try {
    read = JSON.parse(at[2]!);
  } catch {
    // Words that only start with a bracket stay as they are. Cut short by upstream: the step's own value has all of it.
    if (!/^[[{]\s*["[{]/.test(at[2]!)) return line;
    read = Object.entries(args).find(([k]) => name && label(k).toLowerCase() === name.toLowerCase())?.[1] ?? at[2]!.replace(/[{}[\]"]+/g, " ").replace(/\s+/g, " ").trim();
  }
  const said = isMap(read) ? lines(read).join("\n") : value(read);
  return name ? `${name}: ${said}` : said;
}
const plainDetail = (detail: string, args: Args): string =>
  detail.split("\n").filter((l) => !CHECKER_BROKE.test(l.trim())).map((l) => inWords(l, args)).join("\n").trim();

function other(a: Asked): Said {
  const allowed = /^Allow\s/.test(a.text);
  const step = upstreamStep(a.text);
  const risky = riskyName(a.tool) || riskyName(step);
  const detail = plainDetail(a.detail, a.args);
  const more = detail ? [detail] : [];
  // A title upstream wrote for a person ("Update instructions?") is a sentence already.
  if (!allowed) return { ask: `${step}?`, action: step, more, risky };
  return { ask: `May I do this: ${step}?`, action: step, more, risky, ...(more.length ? {} : { unknown: "what it would be done to" }) };
}

/** The question for one step. Never throws. */
export async function askWords(a: Asked, reader: Look): Promise<AskWords> {
  if (a.tool === "suggest_approval_rule" && one(a.args.change) && one(a.args.matchValue)) return ruleOffer(a);
  const until = Date.now() + (a.tool === "record_sale" && Array.isArray(a.args.sales) ? LONG_LOOK_MS : LOOK_MS);
  const look: Look = async (tool, args) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([reader(tool, args), new Promise((done) => (timer = setTimeout(done, Math.max(0, until - Date.now()), undefined)))]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  const page = a.args.webStepApproval;
  const own: Say | undefined = isMap(page) ? () => webStep(page, a.args) : Object.hasOwn(SAY, a.tool) ? SAY[a.tool] : undefined;
  let said: Said;
  try {
    said = own ? await own(a.args, look) : other(a);
  } catch {
    said = { ...other(a), unknown: "what it would be done to" };
  }
  // The lines upstream wrote start with the reason already.
  const why = own && a.reason.trim() && !CHECKER_BROKE.test(a.reason.trim()) ? [`\nWhy I ask: ${a.reason.trim()}`] : [];
  if (said.unknown) {
    const no = !!said.risky || riskyName(a.tool);
    const known = said.more ?? (own ? lines(a.args, ["area"]) : []);
    return {
      text: cap([
        `I can't say plainly what this is for${no ? ", so there is no yes here" : ""}.`,
        `\nThe step: ${lower(said.action)}.\nWhat I don't know: ${said.unknown}.`,
        ...(known.length ? [`\nWhat I do know:\n${known.join("\n").trim()}`] : []),
        ...why,
      ].join("\n")) + (no ? "\n\nTell me in the chat what you want, or do it yourself." : ""),
      about: aboutOf(said, a.args),
      action: said.action,
      yes: !no,
    };
  }
  const under = [...(said.more ?? []), ...why].join("\n").replace(/^\n+/, "").trimEnd();
  const whole = under ? `${said.ask}\n\n${under}` : said.ask;
  const max = said.max ?? MAX_ASK;
  if (whole.length <= max) return { text: whole, about: aboutOf(said, a.args), action: said.action, yes: true, ...(said.picture ? { picture: said.picture } : {}), ...(said.recommend === false ? { recommend: false } : {}), ...(said.post ? { post: said.post } : {}), ...(said.own ? { own: said.own } : {}) };
  const cut = whole.length - max;
  return {
    text: `${whole.slice(0, max).trimEnd()}…\n\n${said.risky ? `This is too long to show here: ${cut} more characters. So there is no yes here. Ask me to make it shorter.` : `There are ${cut} more characters that I can't show here.`}`,
    about: aboutOf(said, a.args),
    action: said.action,
    yes: !said.risky,
  };
}
/** "Make sales invoice INV-0142 final: for Sipho Nkosi, R2,450.00". An email or a message brings its own first words along. */
function aboutOf(said: Said, args: Args): string {
  const short = (s: string) => (s.length > MAX_ABOUT ? `${s.slice(0, MAX_ABOUT).trimEnd()}…` : s);
  if (said.unknown) {
    const which = [kindOf(args), one(args.name)].filter(Boolean).join(" ");
    return short(`${said.action}${which ? `: ${which}` : ""}`);
  }
  const step = said.ask.replace(/^May I do this: /, "").replace(/\?(\s[^?]*)?$/, "");
  const first = said.brings ? said.brings : /\bthis\b/.test(step) ? one((said.more ?? []).find((l) => l.trim())?.trim().split("\n")[0]).replace(/^Subject: /, "") : "";
  return short(first ? `${step}: ${first}` : step);
}
const cap = (s: string) => (s.length > MAX_ASK ? `${s.slice(0, MAX_ASK).trimEnd()}…` : s);
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
