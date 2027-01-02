// What a Stick gets of the records it looked up (agent queue item 1339). Pulsar sends whole records: an invoice of two lines
// is over 3,000 characters, most of them fields that are empty, zero, or the same amount once more in the company's own money.
// The engine cuts a tool's answer at 12,000 characters, so of twenty invoices a Stick saw the first three and a half, and
// nothing told it so. Every one of those characters is paid for, again in each later step of the run.
//
// - Left out: what holds nothing, the bookkeeping of the record itself, and amounts that only repeat another one.
// - Whole records only, as many as fit. The lines inside them go first when that lets more records in.
// - What is the same in all of a list is told once, above it.
// - The answer says how many there are in it, that there may be more, and how to read on.
// Nothing is rounded or reworded: a field that is there is what Pulsar holds.
type Rec = Record<string, unknown>;

/** Of one answer, written as JSON: well under what the engine cuts at, in the middle of a word. */
export const RECORDS_CHARS = 9_000;
/** Always told, also at 0: what they say is the point. */
const ALWAYS = new Set(["name", "docstatus", "enabled", "disabled", "is_active", "status"]);
/** What a record keeps about itself, which nobody asks a Stick about. */
const OWN = new Set(["doctype", "idx", "parent", "parentfield", "parenttype", "modified_by", "_user_tags", "_comments", "_assign", "_liked_by"]);
/** Who wrote it at what minute, and the switches of the form: one record tells them, a list doesn't. */
const NOT_IN_A_LIST = new Set(["owner", "modified", "posting_time", "set_posting_time", "disable_rounded_total", "amount_eligible_for_commission"]);
/** From this many records on, what is the same in all of them is told once. */
const ONCE_FROM = 3;
/** Amounts that mostly repeat another one: the field, and the one it repeats. */
const SAME_AS: Record<string, string> = {
  total: "grand_total", net_total: "total", party_account_currency: "currency", net_amount: "amount", net_rate: "rate", price_list_rate: "rate", rate_with_margin: "rate", item_name: "item_code", title: "name",
  customer_name: "customer", supplier_name: "supplier",
};

const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const nothing = (v: unknown): boolean => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length) || (isRec(v) && !Object.keys(v).length);
const zero = (v: unknown): boolean => v === 0 || v === false || (typeof v === "string" && /^-?0+(\.0+)?$/.test(v));
const same = (a: unknown, b: unknown): boolean => a === b || (a !== undefined && b !== undefined && String(a) === String(b));
const isLines = (v: unknown): v is Rec[] => Array.isArray(v) && v.length > 0 && v.every(isRec);

/** One record without what says nothing. `told` are fields whose 0 is told. Pure; tested. */
export function leanRecord(record: Rec, told: ReadonlySet<string> = ALWAYS): Rec {
  const out: Rec = {};
  for (const [key, v] of Object.entries(record)) {
    if (OWN.has(key) || key.startsWith("_") || nothing(v)) continue;
    if (zero(v) && !told.has(key)) continue;
    const twin = key.startsWith("base_") ? key.slice(5) : SAME_AS[key];
    if (twin && same(v, record[twin])) continue;
    out[key] = isLines(v) ? v.map((line) => leanRecord(line)) : v;
  }
  return out;
}

/** The fields whose 0 says something in this list, because another record of it holds more than 0 there. */
function toldIn(rows: readonly Rec[]): ReadonlySet<string> {
  const told = new Set(ALWAYS);
  for (const row of rows) for (const [key, v] of Object.entries(row)) if (!key.startsWith("base_") && !nothing(v) && !zero(v)) told.add(key);
  return told;
}

/** A record of a list without its lines: how many there are is told in their place. */
const withoutLines = (record: Rec): Rec => Object.fromEntries(Object.entries(record).map(([key, v]) => [key, isLines(v) ? `${v.length} ${v.length === 1 ? "line" : "lines"}` : v]));

/** What is the same in every record, told once, and the records without it. */
function once(rows: readonly Rec[]): { same: Rec; rows: Rec[] } {
  if (rows.length < ONCE_FROM) return { same: {}, rows: [...rows] };
  const same = Object.fromEntries(Object.entries(rows[0]!).filter(([key, v]) => key !== "name" && typeof v !== "object" && rows.every((r) => r[key] === v)));
  return { same, rows: rows.map((r) => Object.fromEntries(Object.entries(r).filter(([key]) => !(key in same)))) };
}

function fitting(rows: readonly Rec[]): number {
  let room = RECORDS_CHARS;
  let n = 0;
  while (n < rows.length && (room -= JSON.stringify(rows[n]).length + 1) >= 0) n++;
  return Math.max(n, Math.min(1, rows.length)); // one at least, so that reading on always gets further
}

/** What pulsar_find answers. `start` and `limit` are what was asked. Pure; tested. */
export function foundAnswer(answer: unknown, start: number, limit: number): unknown {
  const rows = isRec(answer) ? answer.data : undefined;
  if (!Array.isArray(rows) || !rows.every(isRec)) return answer;
  const told = toldIn(rows);
  const all = once(rows.map((r) => Object.fromEntries(Object.entries(leanRecord(r, told)).filter(([key]) => !NOT_IN_A_LIST.has(key)))));
  let lean = all.rows;
  let fit = fitting(lean);
  let cut = false;
  if (fit < lean.length) {
    const short = lean.map(withoutLines);
    cut = short.some((r, i) => JSON.stringify(r) !== JSON.stringify(lean[i]));
    lean = short;
    fit = fitting(lean);
  }
  const more = fit < rows.length || rows.length >= limit;
  const { data: _, ...rest } = answer as Rec;
  return {
    ...rest,
    ...(Object.keys(all.same).length ? { same_in_all: all.same } : {}),
    data: lean.slice(0, fit),
    records: fit,
    ...(more ? { maybe_more: `These are not all: read on with start ${start + fit}. Never count or add up a list that may go on; for sales, debts and bills use business_figures.` } : {}),
    ...(cut ? { lines: "Left out here; pulsar_get reads one record with its lines." } : {}),
    ...(rows.length ? { empty: "A field that isn't there is empty or 0." } : {}),
  };
}

/** What pulsar_get answers: the record, and the names of its fields that hold nothing, for who wants to fill one in. Pure; tested. */
export function gotAnswer(answer: unknown): unknown {
  const record = isRec(answer) ? answer.data : undefined;
  if (!isRec(record)) return answer;
  const lean = leanRecord(record);
  const empty = Object.entries(record).filter(([key, v]) => !(key in lean) && !OWN.has(key) && !key.startsWith("_") && !key.startsWith("base_") && (nothing(v) || zero(v))).map(([key]) => key);
  return { ...(answer as Rec), data: lean, ...(empty.length ? { empty_or_zero: empty.join(", ") } : {}) };
}
