// The standard forms of a South African bid (SBD, and MBD at a municipality), on the buyer's own pages. SBD 1 says "ALL
// BIDS MUST BE SUBMITTED ON THE OFFICIAL FORMS PROVIDED (NOT TO BE RE-TYPED)", so nothing here makes a form anew: plain
// code finds the empty box beside a label on the tender's own page and says what is written there (tender-pack.ts prints
// it). No model has a hand in it.
//
// Only a label that asks for a plain fact of the business is filled in: its name, numbers and addresses. A price, a
// signature, a date, a tax PIN, an identity number, a yes or no, a tick, the points claimed and every declaration stay
// empty, whatever a page says, and are named to the person instead (handWork).
import { printable, textWidth, wrap } from "./form-pdf.js";

/** One page as the sandbox reads it (open-file-script.ts, sheets), in points from the top left. */
export type Sheet = {
  page: number;
  width: number;
  height: number;
  /** Ruled lines: [y, x1, x2] and [x, y1, y2]. */
  across: [number, number, number][];
  down: [number, number, number][];
  /** [x1, y1, x2, y2, text] */
  words: [number, number, number, number, string][];
};

/** What may be written on a form. Each is a fact that anybody at the business can look up. */
export const FACT_FIELDS = ["name", "trading_name", "registration_number", "vat_number", "csd_number", "contact_person", "telephone", "cellphone", "email", "street_address", "postal_address"] as const;
export type FactField = (typeof FACT_FIELDS)[number];
export type Facts = Partial<Record<FactField, string>>;

export const FIELD_WORDS: Readonly<Record<FactField | "bid_number", string>> = {
  name: "Name of the business",
  trading_name: "Trading name",
  registration_number: "Company registration number",
  vat_number: "VAT registration number",
  csd_number: "Central Supplier Database number",
  contact_person: "Contact person",
  telephone: "Telephone number",
  cellphone: "Cellphone number",
  email: "Email address",
  street_address: "Street address",
  postal_address: "Postal address",
  bid_number: "Bid number",
};

/** The forms by the words at their head. A municipality's are called MBD, most others SBD. */
const FORMS: readonly { code: string; what: string; head: RegExp; most: number }[] = [
  { code: "1", what: "Invitation to bid", head: /\bINVITATION TO (BID|TENDER)\b/, most: 3 },
  { code: "4", what: "Bidder's disclosure", head: /\b(BIDDER ?S DISCLOSURE|DECLARATION OF INTEREST)\b/, most: 5 },
  { code: "5", what: "Declaration for procurement above R10 million", head: /\bDECLARATION FOR PROCUREMENT ABOVE R ?10 MILLION\b/, most: 3 },
  { code: "6.1", what: "Preference points claim", head: /\bPREFERENCE POINTS CLAIM FORM\b/, most: 7 },
  { code: "6.2", what: "Local production and content", head: /\bDECLARATION (CERTIFICATE )?FOR LOCAL PRODUCTION AND CONTENT\b/, most: 5 },
  { code: "3.1", what: "Pricing schedule, firm prices", head: /\bPRICING SCHEDULE FIRM PRICES\b/, most: 2 },
  { code: "3.2", what: "Pricing schedule, prices that can change", head: /\bPRICING SCHEDULE NON FIRM PRICES\b/, most: 4 },
  { code: "3.3", what: "Pricing schedule, professional services", head: /\bPRICING SCHEDULE PROFESSIONAL SERVICES\b/, most: 2 },
  { code: "7", what: "Contract form", head: /\bCONTRACT FORM (PURCHASE OF|RENDERING OF|SALE OF)\b/, most: 2 },
  { code: "8", what: "Past supply chain practices", head: /\bDECLARATION OF BIDDER ?S PAST SUPPLY CHAIN MANAGEMENT PRACTICES\b/, most: 3 },
  { code: "9", what: "Independent bid determination", head: /\bCERTIFICATE OF INDEPENDENT BID DETERMINATION\b/, most: 4 },
];

/** Capitals, with every mark that isn't a letter or a number turned into one space. */
export const plain = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/['\u2019]/g, " ")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();

export type FormAt = { form: string; what: string; pages: number[] };

/** Which standard forms stand in a document, with their pages. `pages` holds each page's words, by its number. */
export function formsIn(pages: ReadonlyMap<number, string>): FormAt[] {
  const out: FormAt[] = [];
  let open: { at: FormAt; most: number; ended: boolean } | undefined;
  for (const [page, text] of [...pages].sort((a, b) => a[0] - b[0])) {
    const all = plain(text);
    // The head of a form stands near the top of its page. A list of the forms names many of them, so it is none.
    const top = all.slice(0, 700);
    const named = FORMS.filter((f) => f.head.test(all));
    const code = /\b([SM])BD ?0?(\d{1,2})(?: ?(\d))?\b/.exec(all.slice(0, 160));
    const here = named.length > 2 ? undefined : named.find((f) => f.head.test(top));
    const same = here && open && !open.ended && open.at.form.endsWith(` ${here.code}`);
    if (here && !same) {
      const letter = code?.[1] ?? /\b([SM])BD ?\d/.exec(all)?.[1] ?? "S";
      open = { at: { form: `${letter}BD ${here.code}`, what: here.what, pages: [page] }, most: here.most, ended: false };
      out.push(open.at);
    } else if (open && !open.ended && page === open.at.pages.at(-1)! + 1 && open.at.pages.length < open.most) {
      open.at.pages.push(page);
    } else {
      open = undefined;
      continue;
    }
    // The signature stands at the end of each of them; SBD 1 goes on with its part B.
    if (/\bSIGNATURE\b/.test(all) && !(open.at.form.endsWith(" 1") && !/\bTERMS AND CONDITIONS FOR BIDDING\b/.test(all) && open.at.pages.length === 1)) open.ended = true;
  }
  return out;
}

/** The forms that stand in a document without pages (Word): by their heads, wherever they are, on a line of their own. */
export function formsNamed(text: string): FormAt[] {
  const lines = text.split("\n").map(plain);
  const letter = /\bMBD ?\d/.test(plain(text)) ? "M" : "S";
  return FORMS.filter((f) => lines.some((line, i) => line.length < 160 && (f.head.test(line) || f.head.test(`${line} ${lines[i + 1] ?? ""}`)))).map((f) => ({ form: `${letter}BD ${f.code}`, what: f.what, pages: [1] }));
}

/** What a page asks that only a person may give, in plain words. */
const HAND_WORK: readonly [RegExp, string][] = [
  [/\bSIGNATURE|\bSIGNED\b/, "sign it, with the date"],
  [/\bCAPACITY UNDER WHICH\b|\bCAPACITY\b.{0,40}\bSIGNED\b/, "write in which position you sign"],
  [/\bPROOF OF AUTHORITY\b|\bCOMPANY RESOLUTION\b/, "attach the proof that you may sign, like a company resolution"],
  [/\bUNDERSIGNED\b|\bDECLARE\b|\bCERTIFY THAT\b/, "read what it declares; it is your statement"],
  [/\bYES ?NO\b|\bTICK\b|\bYES\b.{0,12}\bNO\b/, "answer each yes or no and tick the boxes"],
  [/\bIDENTITY NUMBER|\bID NUMBER/, "write in the names and ID numbers it asks for"],
  [/\bCOMPLIANCE SYSTEM PIN\b|\bTAX PIN\b|\bTCS PIN\b/, "write in your tax PIN"],
  [/\bPOINTS CLAIMED\b/, "write in the points you claim"],
  [/\bTOTAL BID PRICE\b|\bBID PRICE IN\b|\bCEILING PRICE\b|\bOFFER TO BE VALID\b|\bPRICE PER UNIT\b/, "fill in your prices"],
  [/\bWITNESS/, "have the witnesses sign"],
  [/\bCOMMISSIONER OF OATHS\b/, "swear it in front of a commissioner of oaths"],
];
export const handWork = (text: string): string[] => {
  const all = plain(text);
  return HAND_WORK.filter(([asks]) => asks.test(all)).map(([, what]) => what);
};

type Label = FactField | "bid_number";
const LABELS: readonly [Label, RegExp][] = [
  ["name", /^(REGISTERED |FULL |LEGAL )?NAME OF (THE )?(BIDDER|TENDERER|COMPANY|FIRM|ENTERPRISE|BIDDING ENTITY|BUSINESS)( (COMPANY|FIRM|TENDERER|BIDDER|ENTERPRISE))*$|^(BIDDER|COMPANY|TENDERER)( S)? NAME$/],
  ["trading_name", /^TRAD(ING AS|E NAME|ING NAME)$/],
  ["registration_number", /^(COMPANY |ENTERPRISE |CK |CIPC )?REGISTRATION (NUMBER|NO)( OF (THE )?(COMPANY|ENTERPRISE))?$/],
  ["vat_number", /^VAT( REGISTRATION)?( NUMBER| NO)?$/],
  ["csd_number", /^(CENTRAL SUPPLIERS? DATABASE|CSD)( REGISTRATION| SUPPLIER)?( NUMBER| NO)?$/],
  ["contact_person", /^(NAME OF )?CONTACT PERSON$/],
  ["telephone", /^(TELEPHONE|TEL|PHONE)( NUMBER| NO)?$/],
  ["cellphone", /^(CELL ?PHONE|CELL|MOBILE)( NUMBER| NO)?$/],
  ["email", /^E ?MAIL( ADDRESS)?$/],
  ["street_address", /^(STREET|PHYSICAL|BUSINESS) ADDRESS$/],
  ["postal_address", /^POSTAL ADDRESS$/],
  ["bid_number", /^(BID|TENDER) (NUMBER|NO)$/],
];
export const labelOf = (text: string): Label | undefined => {
  // "4.3. Name of company/firm:": the number in front isn't part of the label.
  const words = plain(text).replace(/^(\d+ )+(?=[A-Z])/, "");
  return LABELS.find(([, is]) => is.test(words))?.[0];
};
/** Anywhere but in the part of SBD 1 about the bidder, a phone number or address may be asked of somebody else. */
const ON_ANY_FORM = new Set<Label>(["name", "trading_name", "registration_number", "vat_number", "bid_number"]);

type Box = { x1: number; y1: number; x2: number; y2: number };
/** Words written on a page: each line with its place (its top left, in points) and size. */
export type Written = { page: number; field: Label; value: string; size: number; lines: { x: number; y: number; text: string }[] };
export type OpenLabel = { page: number; field: Label; why: "unknown" | "no room" };
export type FilledPage = { written: Written[]; open: OpenLabel[] };

const SIZES = [10, 9.5, 9, 8.5, 8, 7.5, 7, 6.5];

/** The ruled box around a point, when there is a line on all four sides. */
function boxAt(s: Sheet, x: number, y: number): Box | undefined {
  let x1 = -1, x2 = Infinity, y1 = -1, y2 = Infinity;
  for (const [at, from, to] of s.down) if (from - 2 <= y && y <= to + 2) {
    if (at <= x && at > x1) x1 = at;
    if (at > x && at < x2) x2 = at;
  }
  for (const [at, from, to] of s.across) if (from - 2 <= x && x <= to + 2) {
    if (at <= y && at > y1) y1 = at;
    if (at > y && at < y2) y2 = at;
  }
  return x1 < 0 || y1 < 0 || x2 === Infinity || y2 === Infinity ? undefined : { x1, y1, x2, y2 };
}

/** The words of a page box by box, so that a label over two lines in its box reads as one: "TAX COMPLIANCE SYSTEM PIN". */
export function boxTexts(s: Sheet): string {
  const boxes = new Map<string, string[]>();
  for (const [x1, y1, x2, y2, text] of s.words) {
    const b = boxAt(s, (x1 + x2) / 2, (y1 + y2) / 2);
    const key = b ? `${b.x1},${b.y1}` : "";
    boxes.set(key, [...(boxes.get(key) ?? []), text]);
  }
  return [...boxes.values()].map((words) => words.join(" ")).join("\n");
}

type Piece = Box & { text: string };
const inside = (b: Box, w: Box) => (w.x1 + w.x2) / 2 > b.x1 && (w.x1 + w.x2) / 2 < b.x2 && (w.y1 + w.y2) / 2 > b.y1 && (w.y1 + w.y2) / 2 < b.y2;
const LEADER = /[._\u2026]{4,}/;

/** A word like "firm......" is a label and the dotted line after it: each gets its own share of the width. */
function pieces(s: Sheet): { words: Piece[]; blanks: Box[] } {
  const words: Piece[] = [];
  const blanks: Box[] = [];
  for (const [x1, y1, x2, y2, text] of s.words) {
    if (!LEADER.test(text)) {
      if (/^[._\u2026]+$/.test(text)) blanks.push({ x1, y1, x2, y2 });
      else words.push({ x1, y1, x2, y2, text });
      continue;
    }
    const wide = (t: string) => textWidth([...t].filter((ch) => printable(ch)).join(""), 10) || t.length * 5;
    const scale = (x2 - x1) / wide(text);
    let x = x1;
    for (const part of text.split(/([._\u2026]{4,})/)) {
      if (!part) continue;
      const to = x + wide(part) * scale;
      if (LEADER.test(part)) blanks.push({ x1: x, y1, x2: to, y2 });
      else words.push({ x1: x, y1, x2: to, y2, text: part });
      x = to;
    }
  }
  // Dots typed one by one, or a line broken by a space, are one blank.
  blanks.sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1);
  const joined: Box[] = [];
  for (const b of blanks) {
    const last = joined.find((j) => Math.abs(j.y1 - b.y1) < 3 && b.x1 - j.x2 < 6 && b.x1 >= j.x1);
    if (last) last.x2 = Math.max(last.x2, b.x2);
    else joined.push({ ...b });
  }
  return { words, blanks: joined.filter((b) => b.x2 - b.x1 > 30) };
}

/** Words that stand together on one line, a wide gap or a dotted line apart from the next ones. */
function phrases(words: Piece[], blanks: Box[]): Piece[] {
  const out: Piece[] = [];
  for (const w of [...words].sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1)) {
    const mid = (w.y1 + w.y2) / 2;
    const last = out.find((p) => mid > p.y1 && mid < p.y2 && w.x1 >= p.x2 - 1 && w.x1 - p.x2 < (w.y2 - w.y1) * 0.9 && !blanks.some((b) => b.x1 >= p.x2 - 1 && b.x2 <= w.x1 + 1 && mid > b.y1 - 2 && mid < b.y2 + 2));
    if (last) {
      last.x2 = w.x2;
      last.text += ` ${w.text}`;
    } else out.push({ ...w });
  }
  return out;
}

/** Fits a value into a box, as large as there is room for; undefined when it would not be readable. */
function fitted(value: string, box: Box, most = SIZES[0]!): Pick<Written, "size" | "lines"> | undefined {
  const wide = box.x2 - box.x1 - 6;
  const high = box.y2 - box.y1;
  if (wide < 20) return undefined;
  for (const size of SIZES) {
    if (size > most) continue;
    const lines = wrap(value, wide, size);
    const step = size * 1.15;
    if (lines.length > 3 || lines.length * step > high - 1 || lines.some((l) => textWidth(l, size) > wide)) continue;
    // One long word cut in two (an email address, a number) would be read wrongly.
    if (lines.join("").replace(/ /g, "") !== value.replace(/\s/g, "") || value.split(/\s+/).some((w) => textWidth(w, size) > wide)) continue;
    const top = box.y1 + (high - lines.length * step) / 2;
    return { size, lines: lines.map((text, i) => ({ x: box.x1 + 4, y: top + i * step, text })) };
  }
  return undefined;
}

/** Splits a South African number for a form with a box for the area code: 015 / 534 1234. */
const codeAndNumber = (phone: string): [string, string] | undefined => {
  const digits = phone.replace(/[^\d+]/g, "").replace(/^(\+27|0027)/, "0");
  return /^0\d{9}$/.test(digits) ? [digits.slice(0, 3), `${digits.slice(3, 6)} ${digits.slice(6)}`] : undefined;
};

/** Finds the labels on one page of a form and what stands beside each. `form` is its code, like "SBD 1". */
export function fillPage(sheet: Sheet, form: string, facts: Facts & { bid_number?: string }): FilledPage {
  const written: Written[] = [];
  const open: OpenLabel[] = [];
  const { words, blanks } = pieces(sheet);
  const parts = phrases(words, blanks);
  // The words of each ruled box together: a label often runs over two lines in its box.
  const boxes = new Map<string, Box & { words: Piece[] }>();
  for (const w of words) {
    const b = boxAt(sheet, (w.x1 + w.x2) / 2, (w.y1 + w.y2) / 2);
    if (!b) continue;
    const key = `${b.x1},${b.y1},${b.x2},${b.y2}`;
    const cell = boxes.get(key) ?? { ...b, words: [] };
    cell.words.push(w);
    boxes.set(key, cell);
  }
  const textIn = (b: Box) => words.filter((w) => inside(b, w)).sort((a, c) => (Math.abs(a.y1 - c.y1) > 4 ? a.y1 - c.y1 : a.x1 - c.x1)).map((w) => w.text).join(" ");

  // On SBD 1 the buyer's own contact boxes stand above the bidder's, with the same labels.
  const isOne = / 1$/.test(form);
  const heading = parts.find((p) => /^SUPPLIER INFORMATION$|^THE FOLLOWING PARTICULARS (OF BIDDER )?MUST BE FURNISHED/.test(plain(p.text)));
  const after = isOne ? heading?.y2 : undefined;
  const mayFill = (field: Label, y: number) => (after !== undefined ? y > after - 2 : ON_ANY_FORM.has(field) && !(isOne && field === "bid_number"));

  const put = (field: Label, value: string | undefined, box: Box, most?: number) => {
    if (!value || !printable(value)) return void open.push({ page: sheet.page, field, why: "unknown" });
    const fit = fitted(value, box, most);
    if (fit) written.push({ page: sheet.page, field, value, ...fit });
    else open.push({ page: sheet.page, field, why: "no room" });
  };
  const nextBox = (b: Box, y = (b.y1 + b.y2) / 2) => {
    const next = boxAt(sheet, b.x2 + 3, y);
    return next && next.x1 >= b.x2 - 1 ? next : undefined;
  };

  /** The dotted line above a label. With as many lines as labels in a row they go in order; else the one it stands under. */
  const lineAbove = (p: Piece): Box | undefined => {
    const above = blanks.filter((b) => b.y2 <= p.y1 + 3 && p.y1 - b.y2 < 14).sort((a, b) => a.x1 - b.x1);
    if (parts.some((q) => q !== p && (q.y1 + q.y2) / 2 < p.y1 - 2 && above.some((b) => q.y1 > b.y2))) return undefined;
    const row = parts.filter((q) => Math.abs(q.y1 - p.y1) < 4).sort((a, b) => a.x1 - b.x1);
    if (above.length === row.length) return above[row.indexOf(p)];
    const shared = (b: Box) => Math.min(b.x2, p.x2) - Math.max(b.x1, p.x1);
    return above.find((b) => shared(b) > (p.x2 - p.x1) * 0.6);
  };

  const done = new Set<string>();
  for (const cell of boxes.values()) {
    const text = textIn(cell);
    const field = labelOf(text.replace(/[._\u2026]{4,}/g, " "));
    const key = `${cell.x1},${cell.y1}`;
    if (!field || done.has(key) || !mayFill(field, cell.y1)) continue;
    const dots = blanks.find((b) => inside(cell, b));
    const beside = nextBox(cell);
    if (dots && !beside) continue; // a dotted line inside the box: taken below
    done.add(key);
    const value = facts[field];
    if (!beside) {
      // The label and the room for the answer share one box: "Telephone:" with space to the right.
      const right = Math.max(...cell.words.map((w) => w.x2));
      if (/:\s*$/.test(text) && cell.x2 - right > 90) put(field, value, { x1: right + 4, y1: cell.y1, x2: cell.x2, y2: cell.y2 });
      continue;
    }
    const there = plain(textIn(beside));
    if (field === "csd_number" && /^MAAA$/.test(there)) {
      // The form prints the first letters of the number itself.
      const m = Math.max(...words.filter((w) => inside(beside, w)).map((w) => w.x2));
      const w = words.find((one) => inside(beside, one))!;
      const rest = value && /^MAAA\d+$/i.test(value) ? value.slice(4) : undefined;
      put(field, rest, { x1: m - 3, y1: w.y1 - 2, x2: beside.x2, y2: w.y2 + 2 });
    } else if (there === "CODE") {
      const codeBox = nextBox(beside);
      const word = codeBox && nextBox(codeBox);
      const numberBox = word && plain(textIn(word)) === "NUMBER" ? nextBox(word) : undefined;
      const split = value ? codeAndNumber(value) : undefined;
      if (!codeBox || !numberBox || textIn(codeBox) || textIn(numberBox)) continue;
      if (value && !split) open.push({ page: sheet.page, field, why: "no room" });
      else {
        put(field, split?.[0], codeBox);
        if (split) put(field, split[1], numberBox);
      }
    } else if (!there) put(field, value, beside);
  }

  for (const p of parts) {
    const field = labelOf(p.text);
    if (!field || !mayFill(field, p.y1)) continue;
    const mid = (p.y1 + p.y2) / 2;
    const cell = boxAt(sheet, (p.x1 + p.x2) / 2, mid);
    if (cell && done.has(`${cell.x1},${cell.y1}`)) continue;
    const onLine = (b: Box) => mid > b.y1 - 3 && mid < b.y2 + 3 && b.x1 >= p.x2 - 2 && (!cell || b.x1 < cell.x2);
    const blockers = (b: Box) => parts.some((q) => q !== p && Math.abs((q.y1 + q.y2) / 2 - mid) < 4 && q.x1 > p.x2 && q.x1 < b.x1);
    let line = blanks.filter(onLine).sort((a, b) => a.x1 - b.x1)[0];
    if (!line) {
      // A drawn line in place of dots.
      const rule = sheet.across.filter(([y, from, to]) => y > mid - 2 && y < p.y2 + 8 && from >= p.x2 - 4 && from < p.x2 + 160 && to - from > 60).sort((a, b) => a[1] - b[1])[0];
      if (rule && !cell) line = { x1: rule[1], y1: p.y1 - 2, x2: rule[2], y2: rule[0] };
    }
    if (line && blockers(line)) line = undefined;
    // "........ over Name of bidder": the lines stand above their labels, at the foot of a declaration.
    if (!line && field === "name") line = lineAbove(p);
    if (!line) continue;
    if (words.some((w) => w.x1 < line!.x2 - 2 && w.x2 > line!.x1 + 2 && (w.y1 + w.y2) / 2 > line!.y1 && (w.y1 + w.y2) / 2 < line!.y2)) continue;
    // Written just above the dots, so that both can be read.
    const high = Math.max(12, line.y2 - line.y1);
    put(field, facts[field], { x1: line.x1, y1: line.y2 - high - 2.5, x2: line.x2, y2: line.y2 - 2 }, 9.5);
  }
  return { written, open };
}
