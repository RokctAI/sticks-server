// The bid pack of a tender (tenders_checklist, tenders_pack): one file that a person checks, signs and hands in.
//
// - The checklist is the Stick's reading of the documents, but plain code holds every line against the page it names
//   (tender-files.ts, says): a line whose words don't stand there is given back and not kept.
// - The forms are the buyer's own pages with the business's own facts written on them (tender-forms.ts). Prices,
//   signatures, dates, the tax PIN, ID numbers, yes or no answers, points claimed and declarations stay empty, and the
//   first page names them as the person's own.
// - Where the tender wants its forms filled in by hand, nothing is written on them: the pack says what goes where.
// - The pack never says that it was handed in, and nothing here sends it.
import { FormPdf, jpegSize, MARGIN, printable, WIDTH } from "./form-pdf.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { pageOf, type Job, type Reader, type TenderDoc } from "./tender-files.js";
import { boxTexts, FACT_FIELDS, labelOf, FIELD_WORDS, fillPage, handWork, plain, type FactField, type Facts, type FormAt, type Written } from "./tender-forms.js";
import { asksFor, pointsIn, provenBy, scoreOf, twoWaysOfPoints, type PaperText, type Work } from "./tender-marks.js";
import { BID_FACTS_TABLE_SQL, TENDER_PACKS_OPEN_SQL, TENDER_PACKS_TABLE_SQL } from "./tender-pack-table.js";

export const CHECK_KINDS = ["paper", "form", "price", "briefing", "grading", "closing", "hand_in", "rule", "score", "minimum"] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
export type CheckItem = { need: string; must: boolean; kind: CheckKind; file: string; page?: number; words: string; seen?: true; points?: number; expect?: number; why?: string; part?: string };
export const MOST_ITEMS = 80;

export class PackError extends Error {}

const line = (v: unknown, most: number): string => (typeof v === "string" ? v.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, most) : "");

/**
 * Holds each line against the document it names. What doesn't stand there comes back with the reason. A line without its
 * page, or with the wrong one, gets the page where its words are found. `forms`: lines for a standard form that the pack
 * takes in by itself.
 */
export function checkedItems(raw: unknown, docs: TenderDoc[]): { kept: CheckItem[]; refused: { need: string; why: string }[]; forms: string[] } {
  if (!Array.isArray(raw) || !raw.length) throw new PackError("items is a list of what the tender asks for");
  if (raw.length > MOST_ITEMS) throw new PackError(`at most ${MOST_ITEMS} items a call`);
  const kept: CheckItem[] = [];
  const refused: { need: string; why: string }[] = [];
  const forms: string[] = [];
  for (const one of raw as Record<string, unknown>[]) {
    const need = line(one?.need, 200);
    const words = line(one?.words, 600);
    const kind = String(one?.kind ?? "") as CheckKind;
    const no = (why: string) => refused.push({ need: need || "(no name)", why });
    if (!need) no("need says in a few words what is asked for");
    else if (!CHECK_KINDS.includes(kind)) no(`kind is one of ${CHECK_KINDS.join(", ")}`);
    else {
      const doc = docs.find((d) => d.id === String(one.file ?? ""));
      const page = Number(one.page) || undefined;
      if (!doc || doc.problem || doc.kind === "zip") no("file is the number of a file that was read, from tenders_read");
      else {
        const at = pageOf(doc, page, words);
        const code = kind === "form" ? /\b[SM]BD ?0?(\d{1,2}(\.\d)?)/i.exec(need)?.[1] : undefined;
        if (at.found === "no" && code && docs.some((d) => d.forms.some((f) => f.form.endsWith(` ${code}`)))) forms.push(need);
        else if (at.found === "no") no("Those words don't stand in that file. Copy one sentence exactly as tenders_read gave it. If the documents don't ask for it, leave it out.");
        else if (kind === "score" || kind === "minimum") {
          const points = pointsIn(one.points, words);
          const expect = one.expect === undefined || one.expect === null || one.expect === "" ? undefined : Number(one.expect);
          if (points === undefined) no("points is the number of points as it stands in those words. Copy the words with the number in them.");
          else if (expect !== undefined && !(expect >= 0 && expect <= points)) no(`expect is your guess of what this bid gets, from 0 to ${points}`);
          else kept.push({ need, must: true, kind, file: doc.id, ...(at.page ? { page: at.page } : {}), words, ...(at.found === "seen" ? { seen: true as const } : {}), points, ...(line(one.part, 80) ? { part: line(one.part, 80) } : {}), ...(kind === "score" && expect !== undefined ? { expect, why: line(one.why, 200) } : {}) });
        }
        else kept.push({ need, must: one.must !== false && one.must !== "false", kind, file: doc.id, ...(at.page ? { page: at.page } : {}), words, ...(at.found === "seen" ? { seen: true as const } : {}) });
      }
    }
  }
  return { kept, refused, forms };
}

const sameNeed = (a: CheckItem, b: CheckItem) => a.kind === b.kind && plain(a.need) === plain(b.need);

export type PackStore = ReturnType<typeof packStore>;
export function packStore(query: SqlQuery) {
  let ready: Promise<unknown> | undefined;
  const tables = () => (ready ??= Promise.all([query(TENDER_PACKS_TABLE_SQL, []).then(() => query(TENDER_PACKS_OPEN_SQL, [])), query(BID_FACTS_TABLE_SQL, [])]).catch((error) => {
    ready = undefined;
    throw error;
  }));
  return {
    async checklist(org: string, kind: string, slug: string): Promise<CheckItem[]> {
      await tables();
      const rows = (await query(`SELECT checklist FROM sticks_tender_packs WHERE org_id = $1 AND kind = $2 AND slug = $3`, [org, kind, slug])) as { checklist: CheckItem[] }[];
      return rows[0]?.checklist ?? [];
    },
    /** Adds lines to a checklist; one with the same words and kind takes the place of the old one. */
    async keep(org: string, kind: string, slug: string, items: CheckItem[], again: boolean): Promise<CheckItem[]> {
      const before = again ? [] : await this.checklist(org, kind, slug);
      await tables();
      const all = [...before.filter((b) => !items.some((i) => sameNeed(i, b))), ...items].slice(-MOST_ITEMS * 2);
      await query(
        `INSERT INTO sticks_tender_packs (org_id, kind, slug, checklist) VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (org_id, kind, slug) DO UPDATE SET checklist = EXCLUDED.checklist, updated_at = now()`,
        [org, kind, slug, JSON.stringify(all)],
      );
      return all;
    },
    /** What the last pack still missed, so that the final Submit can be held against it (tender-open.ts). */
    async leaveOpen(org: string, kind: string, slug: string, open: string[]): Promise<void> {
      await tables();
      await query(`UPDATE sticks_tender_packs SET open = $4::jsonb WHERE org_id = $1 AND kind = $2 AND slug = $3`, [org, kind, slug, JSON.stringify(open)]);
    },
    /** By slug; null for a bid without a pack. Without a slug: whether this business has any pack at all. */
    async openOf(org: string, slug: string): Promise<string[] | null> {
      await tables();
      const rows = (await query(`SELECT open FROM sticks_tender_packs WHERE org_id = $1 AND ($2 = '' OR slug = $2) AND open IS NOT NULL LIMIT 1`, [org, slug])) as { open: string[] }[];
      return rows[0]?.open ?? null;
    },
    async facts(org: string): Promise<Facts> {
      await tables();
      const rows = (await query(`SELECT facts FROM sticks_bid_facts WHERE org_id = $1`, [org])) as { facts: Facts }[];
      return rows[0]?.facts ?? {};
    },
    async say(org: string, facts: Facts): Promise<Facts> {
      const all = { ...(await this.facts(org)), ...facts };
      for (const key of FACT_FIELDS) if (!all[key]) delete all[key];
      await query(`INSERT INTO sticks_bid_facts (org_id, facts) VALUES ($1, $2::jsonb) ON CONFLICT (org_id) DO UPDATE SET facts = EXCLUDED.facts, updated_at = now()`, [org, JSON.stringify(all)]);
      return all;
    },
    /** The business's references and people, kept with those facts. */
    async work(org: string): Promise<Work> {
      return ((await this.facts(org)) as { work?: Work }).work ?? {};
    },
    async sayWork(org: string, work: Work): Promise<Work> {
      const all = { ...(await this.work(org)), ...work };
      await this.say(org, { work: all } as Facts);
      return all;
    },
  };
}

const RIGHT: Partial<Record<FactField, [RegExp, string]>> = {
  vat_number: [/^4\d{9}$/, "A VAT number has ten digits and starts with 4."],
  csd_number: [/^MAAA\d{7}$/, "A Central Supplier Database number is MAAA and seven digits."],
  email: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "That is not an email address."],
};
/** What the owner said for the forms. An empty one takes it away again. */
export function saidFacts(raw: unknown): Facts {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new PackError("facts holds what the owner told you, by name");
  const out: Facts = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(FACT_FIELDS as readonly string[]).includes(key)) throw new PackError(`${line(key, 40)} is not filled in for a person. Only these are: ${FACT_FIELDS.join(", ")}.`);
    const field = key as FactField;
    let said = line(value, 160);
    if (field === "vat_number") said = said.replace(/\s/g, "");
    if (field === "csd_number") said = said.replace(/\s/g, "").toUpperCase();
    const right = RIGHT[field];
    if (said && right && !right[0].test(said)) throw new PackError(`${right[1]} Ask the owner to look again.`);
    if (!printable(said)) throw new PackError(`${FIELD_WORDS[field]} holds a letter that can't be printed on a form.`);
    out[field] = said;
  }
  return out;
}

/** Whether this fact stands in one of the messages: a number by its digits, anything else by all of its words. */
export function toldIn(field: FactField, value: string, messages: readonly string[]): boolean {
  const squash = (t: string) => plain(t).replace(/ /g, "");
  const digits = (t: string) => t.replace(/\D/g, "");
  const wanted = squash(value);
  if (wanted.length < 2) return false;
  return messages.some((m) => {
    // 082 555 0101 and +27 82 555 0101 are one number.
    if (field === "telephone" || field === "cellphone") return digits(value).length >= 9 && digits(m).includes(digits(value).slice(-9));
    if (field === "csd_number") return digits(value).length === 7 && digits(m).includes(digits(value));
    if (squash(m).includes(wanted)) return true;
    if (field === "email" || field === "vat_number" || field === "registration_number") return false;
    const there = new Set(plain(m).split(" "));
    return plain(value).split(" ").every((w) => there.has(w));
  });
}

/** A paper the business keeps in Pulsar for its bids. */
export type HeldPaper = { key: string; label: string; held: boolean; file?: string; expires?: string; expired?: boolean; note?: string };
/** A line of the checklist that one of those papers answers. */
const PAPER_FOR: readonly [string, RegExp][] = [
  ["tax_clearance", /\bTAX\b.{0,30}\b(CLEARANCE|COMPLIANCE|STATUS)\b|\bTAX PIN\b/],
  ["csd", /\bCSD\b|\bCENTRAL SUPPLIER/],
  ["bbbee", /\bB ?B ?BEE\b|\bBROAD BASED\b/],
  ["cidb", /\bCIDB\b|\bCONTRACTOR GRADING\b/],
  ["coida", /\bCOIDA\b|\bLETTER OF GOOD STANDING\b|\bCOMPENSATION (FUND|COMMISSIONER)\b/],
  ["cipc", /\bCIPC\b|\b(COMPANY|BUSINESS|ENTITY) REGISTRATION (DOCUMENTS?|PAPERS?|CERTIFICATE)\b|\bCERTIFICATE OF INCORPORATION\b/],
  ["rates", /\bMUNICIPAL (RATES|ACCOUNTS?|SERVICES|CLEARANCE)\b|\bRATES AND TAXES\b/],
  ["financials", /\bFINANCIAL STATEMENTS?\b/],
  ["bank_letter", /\bBANK(ING)? (CONFIRMATION|RATING|CODE|LETTER|DETAILS LETTER)\b|\bLETTER FROM (THE|YOUR|A) BANK\b/],
];
export const paperFor = (item: CheckItem): string | undefined => (item.kind === "paper" || item.kind === "grading" ? PAPER_FOR.find(([, is]) => is.test(plain(item.need)))?.[0] : undefined);

/** Words in a tender that ask for its forms to be filled in with a pen, or forbid it on a computer. */
const BY_HAND = /\b(COMPLETED?|FILLED|FILL) (IN )?(\w+ ){0,6}(IN )?(BLACK INK|BLACK PEN|INK|HANDWRITING|BY HAND)\b|\b(IN|USING|WITH) (BLACK )?INK\b|\bHAND ?WRITTEN\b|\b(DIGITALLY|ELECTRONICALLY) COMPLET\w* (\w+ ){0,25}(DISQUALIF|REJECT|NOT BE ACCEPTED|INVALID)|\bNOT (\w+ ){0,4}(TYPED|TYPE)\b/;
type Cited = { file: string; page?: number; words: string };
/** The first line of the documents that says it, read together with the line after it. */
function firstLine(docs: TenderDoc[], is: (words: string) => boolean): Cited | undefined {
  for (const doc of docs) for (const [page, text] of doc.texts) {
    const lines = text.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const two = `${lines[i]} ${lines[i + 1] ?? ""}`.trim();
      if (is(plain(two))) return { file: doc.id, ...(doc.pages ? { page } : {}), words: two.slice(0, 260) };
    }
  }
  return undefined;
}
// "NOT TO BE RE-TYPED" is on every SBD 1: it means the buyer's own form, which this is.
export const byHand = (docs: TenderDoc[]) => firstLine(docs, (words) => BY_HAND.test(words.replace(/\bNOT TO BE RE ?TYPED\b/g, "")));

/** What a buyer asks of the document as a whole. The pack holds its forms alone, so the person has to know this. */
const WHOLE_DOCUMENT: readonly [string, RegExp][] = [
  ["Put your initials on every page", /\bINITIAL(L?ED|S)? (ON )?(EVERY|EACH|ALL) (\w+ )?PAGES?\b|\b(EVERY|EACH|ALL) PAGES? (\w+ ){0,10}INITIAL(L?ED|S)?\b/],
  ["Sign or stamp every page", /\b(SIGN|STAMP)\w* (ON )?(EVERY|EACH) PAGE\b|\b(EVERY|EACH) PAGE (\w+ ){0,8}(SIGNED|STAMPED)\b/],
  ["Hand the whole document back, with no page taken out", /\bNO PAGES?( S)? (\w+ ){0,3}REMOVED\b|\bNOT REMOVE (ANY |THE )?PAGES?\b|\bSUBMITTED AS A WHOLE\b/],
];
export const wholeDocument = (docs: TenderDoc[]): (Cited & { what: string })[] =>
  WHOLE_DOCUMENT.flatMap(([what, asks]) => {
    const at = firstLine(docs, (words) => asks.test(words));
    return at ? [{ what, ...at }] : [];
  });

export type PackFacts = { facts: Facts; from: Partial<Record<FactField, "record" | "owner">> };
/** What the owner said wins over the record: it was said for this. */
export function joinFacts(record: Record<string, unknown>, owner: Facts): PackFacts {
  const facts: Facts = {};
  const from: PackFacts["from"] = {};
  for (const field of FACT_FIELDS) {
    const kept = line(record[field], 160);
    const said = owner[field];
    if (said) [facts[field], from[field]] = [said, "owner"];
    else if (kept) [facts[field], from[field]] = [kept, "record"];
  }
  return { facts, from };
}

const MOST_FORM_PAGES = 45;
const MOST_PAPER_PAGES = 30;
/** A chat takes a file up to 10 MB. */
const MOST_BYTES = 9.5 * 1024 * 1024;

export type PackInput = {
  tender: Record<string, unknown>;
  docs: TenderDoc[];
  checklist: CheckItem[];
  facts: PackFacts;
  papers: HeldPaper[];
  /** Fetches one of the papers, when the person who asks may have it. */
  paper: (key: string) => Promise<{ name: string; data: Uint8Array } | undefined>;
  /** The owner said that typed forms are fine, though the tender speaks of ink. */
  typed: boolean;
  /** References and people, as the owner told them. */
  work?: Work;
  today: string;
};
export type PackFile = { name: string; bytes: Uint8Array };
export type PackAnswer = {
  files: PackFile[];
  /** What the Stick tells the person, in the words of the pack. */
  said: Record<string, unknown>;
};

type FormPage = { doc: TenderDoc; form: FormAt; page: number; width: number; height: number; picture: Uint8Array; written: Written[]; words: string };

const cite = (item: { file: string; page?: number }) => `file ${item.file}${item.page ? `, page ${item.page}` : ""}`;
/** A stranger's words on our page: what the fonts can't print is left out. */
const print = (text: string): string => [...text.replace(/\u2011/g, "-").replace(/[\t\n]/g, " ")].map((ch) => (printable(ch) ? ch : " ")).join("").replace(/ {2,}/g, " ").trim();

export async function makePack(reader: Reader, who: { stick: string; job: Job }, input: PackInput): Promise<PackAnswer> {
  const { docs, checklist, facts } = input;
  const hand = byHand(docs);
  const write = !hand || input.typed;
  const whole = wholeDocument(docs);
  const bidNumber = line(input.tender.number, 80);

  // Each standard form once: the first file that has it. A second copy is named, not printed again.
  const forms: { doc: TenderDoc; form: FormAt }[] = [];
  const again: string[] = [];
  const inWord: { doc: TenderDoc; form: FormAt }[] = [];
  for (const doc of docs) for (const form of doc.forms) {
    if (!doc.pages) inWord.push({ doc, form });
    else if (forms.some((f) => f.form.form.slice(1) === form.form.slice(1))) again.push(`${form.form} (${cite({ file: doc.id, page: form.pages[0] })})`);
    else forms.push({ doc, form });
  }
  const wordOnly = inWord.filter((w) => !forms.some((f) => f.form.form.slice(1) === w.form.form.slice(1)));

  const pages: FormPage[] = [];
  const open = new Map<FactField | "bid_number", string>();
  let left = MOST_FORM_PAGES;
  for (const { doc, form } of forms) {
    const wanted = form.pages.slice(0, left);
    left -= wanted.length;
    for (const { sheet, picture } of wanted.length ? await reader.sheets(who.stick, who.job, doc.source, wanted) : []) {
      const filled = fillPage(sheet, form.form, { ...facts.facts, ...(bidNumber ? { bid_number: bidNumber } : {}) });
      for (const o of filled.open) if (o.why === "unknown" && !open.has(o.field)) open.set(o.field, `${form.form}, ${cite({ file: doc.id, page: sheet.page })}`);
      pages.push({ doc, form, page: sheet.page, width: sheet.width, height: sheet.height, picture, written: filled.written, words: boxTexts(sheet) });
    }
  }

  // The papers: what the business keeps goes in, and what is missing or out of date is said.
  const have = new Map(input.papers.map((p) => [p.key, p]));
  const asked = new Set(checklist.map(paperFor).filter((k): k is string => Boolean(k)));
  // Text of each paper that could be read, to see which of the facts it shows. A scan has none.
  const texts: PaperText[] = [];
  const inside: { label: string; name: string; pages: { width: number; height: number; picture: Uint8Array }[] }[] = [];
  const beside = new Map<string, string>();
  let paperPages = MOST_PAPER_PAGES;
  for (const key of asked) {
    const p = have.get(key);
    if (!p?.held || !p.file) continue;
    const got = await input.paper(key).catch(() => undefined);
    if (!got) {
      beside.set(key, "kept in your documents; add it yourself");
      continue;
    }
    const size = jpegSize(got.data);
    if (size) {
      const wide = Math.min(1, 515 / size.width, 760 / size.height);
      inside.push({ label: p.label, name: got.name, pages: [{ width: size.width * wide, height: size.height * wide, picture: got.data }] });
      continue;
    }
    const read = await reader.own(who.stick, who.job, got.data, paperPages).catch(() => undefined);
    if (!read?.sheets.length) {
      beside.set(key, `kept in your documents as ${print(got.name)}; add it yourself`);
      continue;
    }
    paperPages -= read.sheets.length;
    texts.push({ paper: p, text: read.sheets.map((s) => boxTexts(s.sheet)).join("\n") });
    inside.push({ label: p.label, name: got.name, pages: read.sheets.map((s) => ({ width: s.sheet.width, height: s.sheet.height, picture: s.picture })) });
    if (read.pages > read.sheets.length) beside.set(key, `only its first ${read.sheets.length} of ${read.pages} pages fit in here; add the rest`);
  }
  // A paper this tender doesn't ask for can still show that a fact is right.
  for (const p of input.papers) {
    if (!p.held || !p.file || asked.has(p.key)) continue;
    const got = await input.paper(p.key).catch(() => undefined);
    const read = got && !jpegSize(got.data) ? await reader.own(who.stick, who.job, got.data, 4).catch(() => undefined) : undefined;
    if (read?.sheets.length) texts.push({ paper: p, text: read.sheets.map((s) => boxTexts(s.sheet)).join("\n") });
  }
  const readable = texts.filter((t) => plain(t.text).length > 20);
  const proven = provenBy(facts.facts, readable);
  const proof = (field: string): string => {
    const by = proven[field as FactField];
    return by === undefined ? "" : by ? `. Proven by: ${by}` : ". Not proven by a paper you keep here";
  };
  const score = scoreOf(checklist);
  const twoWays = twoWaysOfPoints(docs);
  const wants = asksFor(checklist);
  const references = input.work?.references ?? [];
  const people = input.work?.people ?? [];
  const closes = /^\d{4}-\d{2}-\d{2}/.exec(String(input.tender.closes ?? ""))?.[0];
  const state = (item: CheckItem): string => {
    const key = paperFor(item);
    const p = key ? have.get(key) : undefined;
    // Pulsar names the four usual papers always, and the others only when the business keeps them.
    if (!key || !p) return "you add it";
    if (!p.held) return "missing";
    if (p.expired) return `out of date${p.expires ? ` since ${p.expires}` : ""}: get a new one`;
    if (p.expires && closes && p.expires < closes) return `runs out on ${p.expires}, before the tender closes: get a new one`;
    if (inside.some((i) => i.label === p.label)) return `in this pack${beside.has(key) ? ` (${beside.get(key)})` : ""}${p.expires ? `, good until ${p.expires}` : ""}`;
    return beside.get(key) ?? "you say you have it; add it";
  };
  // A number like the VAT number is no paper, though a Stick may list it as one: it stands on the forms.
  const onForms = (i: CheckItem) => {
    const field = labelOf(i.need);
    return field && write && pages.some((p) => p.written.some((w) => w.field === field)) ? "written on the forms in this pack" : undefined;
  };
  const papers = checklist.filter((i) => paperFor(i) || i.kind === "paper").map((i) => ({ need: i.need, must: i.must, where: cite(i), state: onForms(i) ?? state(i) }));

  const ready = (p: { state: string }) => p.state.startsWith("in this pack") || p.state.startsWith("written on");

  // What only the person does, form by form, read from the form's own words.
  const yours = [...forms.map((f) => ({ ...f, words: [...f.form.pages.map((p) => f.doc.texts.get(p) ?? ""), ...pages.filter((p) => p.form === f.form).map((p) => p.words)].join("\n"), at: cite({ file: f.doc.id }) + `, page ${f.form.pages.join(", ")}` })), ...wordOnly.map((w) => ({ ...w, words: "", at: `${cite({ file: w.doc.id })}, a Word file: open it and fill it in` }))].map((f) => ({
    form: `${f.form.form} ${f.form.what}`,
    where: f.at,
    does: f.words ? handWork(f.words) : ["fill it in", "sign it, with the date"],
  }));
  const writtenDown = pages.flatMap((p) => p.written.map((w) => ({ where: `${p.form.form}, ${cite({ file: p.doc.id, page: p.page })}`, field: w.field, value: w.value })));
  const shown = new Map<string, { where: string; what: string; value: string; from: string; field: string }>();
  for (const w of writtenDown) {
    const value = w.field === "telephone" ? (facts.facts.telephone ?? w.value) : w.field === "csd_number" ? (facts.facts.csd_number ?? w.value) : w.value;
    shown.set(`${w.where}\0${w.field}`, { where: w.where, what: FIELD_WORDS[w.field], value, from: w.field === "bid_number" ? "the tender" : facts.from[w.field] === "owner" ? "you said so in the chat" : "your business's record", field: w.field });
  }

  // What a bid can't go in with, in words that the owner reads on the card of the final Submit.
  const stillOpen = [
    ...papers.filter((p) => p.must && !ready(p) && p.state !== "you add it").map((p) => `${p.need}: ${p.state}`),
    ...[...open.keys()].map((f) => `${FIELD_WORDS[f]}: left open on the forms`),
    ...(score?.minimums ?? []).filter((m) => m.below).map((m) => `Points${m.part ? ` for ${m.part}` : ""}: below the ${m.needs} that is needed, by your own guess`),
    ...docs.filter((d) => d.problem).map((d) => `File ${d.id} ${line(d.title, 60)}: not read`),
  ].slice(0, 20);

  const cover = (part?: string): FormPdf => {
    const pdf = new FormPdf();
    pdf.y = 56;
    const title = print(line(input.tender.title, 160)) || "Tender";
    pdf.at(MARGIN, pdf.y, "Bid pack", { size: 20, bold: true });
    pdf.y += 30;
    pdf.para([{ text: title, bold: true }], 0, "", 3);
    const about: [string, unknown][] = [["Bid number", input.tender.number], ["Buyer", input.tender.buyer], ["Closes", input.tender.closes], ["For", facts.facts.name], ["Made on", input.today]];
    pdf.table([110, WIDTH - 110], about.filter(([, v]) => line(v, 200)).map(([k, v]) => [k, print(line(v, 200))]), { bold: [0] });
    pdf.y += 8;
    pdf.para([{ text: "This bid has not been handed in and nobody has signed it. ", bold: true }, "Check every page, do what is listed below, then hand it in yourself, in the way and by the time the tender says."], 0, "", 8);
    if (part) pdf.para([part], 0, "", 8);
    const head = (text: string) => {
      pdf.need(60);
      pdf.y += 6;
      pdf.at(MARGIN, pdf.y, text, { size: 12, bold: true });
      pdf.y += 20;
    };
    if (hand) {
      head(write ? "The tender speaks of filling in by hand" : "Fill the forms in with a pen");
      pdf.para([`"${print(hand.words)}" (${cite(hand)}). `, write ? "You said that typed forms are fine, so they are typed." : "So nothing is typed on the forms in this pack. Further on stands what to write where."]);
    }
    head("What you do yourself");
    let n = 0;
    for (const y of yours) pdf.para([{ text: `${print(y.form)} (${y.where}): `, bold: true }, `${y.does.join("; ") || "check it"}.`], 20, `${++n}.`, 4);
    for (const i of checklist.filter((c) => ["price", "briefing", "hand_in", "form"].includes(c.kind) && !yours.some((y) => formNamed(c) && plain(y.form).startsWith(plain(formNamed(c)))))) pdf.para([{ text: `${print(i.need)} `, bold: true }, `(${cite(i)}): "${print(i.words).slice(0, 220)}"`], 20, `${++n}.`, 4);
    for (const w of whole) pdf.para([{ text: `${w.what} `, bold: true }, `(${cite(w)}): "${print(w.words).slice(0, 220)}"`], 20, `${++n}.`, 4);
    if (twoWays) pdf.para([{ text: "Fill in and sign the forms of every way of claiming points ", bold: true }, `(${twoWays.map((w) => `${w.what}: ${cite(w)}`).join("; ")}). Only one of them counts for the points, but a form left out can put the bid out.`], 20, `${++n}.`, 4);
    if (!yours.length) pdf.para(["The tender's standard forms were not found in its files. Look in the documents yourself."]);
    head(papers.length ? `Papers it asks for: ${papers.filter(ready).length} of ${papers.length} ready` : "Papers it asks for");
    if (papers.length) pdf.table([WIDTH * 0.46, WIDTH * 0.2, WIDTH * 0.34], [["Paper", "Asked for in", "Where it is"], ...papers.map((p) => [print(p.need) + (p.must ? "" : " (if it applies)"), p.where, print(p.state)])]);
    else pdf.para(["No papers are on the checklist."]);
    pdf.y += 8;
    const rules = checklist.filter((c) => ["closing", "grading", "rule"].includes(c.kind) && !paperFor(c));
    if (rules.length) {
      head("Dates and rules");
      for (const i of rules) pdf.para([{ text: `${print(i.need)} `, bold: true }, `(${cite(i)}): "${print(i.words).slice(0, 260)}"`], 14, "\u2022", 4);
    }
    if (score) {
      head("What the buyer gives points for");
      pdf.para(["The points are the buyer's. What this bid may get is a guess by your Stick, not the buyer's score: change it where you know better."], 0, "", 6);
      pdf.table([WIDTH * 0.32, WIDTH * 0.17, WIDTH * 0.1, WIDTH * 0.1, WIDTH * 0.31], [["What", "Stands in", "Points", "Guess", "Why"], ...score.lines.map((l) => [print(l.need), cite(l.where), String(l.points), l.expect === undefined ? "?" : String(l.expect), print(l.why)]), ["Together", "", String(score.points), score.guessed ? String(score.expect) : "?", score.minimums.map((m) => `The buyer wants at least ${m.needs}${m.part ? ` for ${print(m.part)}` : ""}.`).join(" ")]]);
      pdf.y += 6;
      for (const m of score.minimums.filter((m) => m.below)) pdf.para([{ text: `By this guess the bid stays below the ${m.needs} it needs${m.part ? ` for ${print(m.part)}` : ""}, and then its price isn't looked at. `, bold: true }, "Look at the lines with the most points first."], 0, "", 8);
    }
    if (references.length || people.length) {
      head("References and people");
      pdf.para(["As you told them. Where the buyer has a page of its own for this, copy them onto it, and check that each person agreed to be named."], 0, "", 6);
      if (references.length) pdf.table([WIDTH * 0.24, WIDTH * 0.3, WIDTH * 0.1, WIDTH * 0.14, WIDTH * 0.22], [["Client", "Work", "Year", "Worth", "Who to call"], ...references.map((r) => [r.client, r.work, r.year, r.worth, r.contact].map((v) => print(v ?? "")))]);
      if (references.length && people.length) pdf.y += 8;
      if (people.length) pdf.table([WIDTH * 0.3, WIDTH * 0.3, WIDTH * 0.4], [["Name", "Does", "Experience"], ...people.map((r) => [r.name, r.role, r.experience].map((v) => print(v ?? "")))]);
      pdf.y += 8;
    }
    const values = [...shown.values()];
    if (values.length) {
      head(write ? "What was filled in for you: check each one" : "What to write where");
      pdf.table([WIDTH * 0.24, WIDTH * 0.22, WIDTH * 0.27, WIDTH * 0.27], [["Form", "Line", "Words", "From"], ...values.map((v) => [v.where, v.what, print(v.value), print(v.from + proof(v.field))])]);
      pdf.y += 8;
    }
    if (open.size) {
      head("Not known, so left open");
      for (const [field, where] of open) pdf.para([{ text: `${FIELD_WORDS[field]} `, bold: true }, `(${where})`], 14, "\u2022", 3);
    }
    head("In this pack");
    const list = [...forms.map((f) => `${f.form.form} ${f.form.what}, the buyer's own page${f.form.pages.length > 1 ? "s" : ""} (${cite({ file: f.doc.id, page: f.form.pages[0] })})`), ...inside.map((i) => `${i.label} (${print(i.name)})`)];
    if (list.length) for (const l of list) pdf.para([l], 14, "\u2022", 2);
    else pdf.para(["Only these pages: no form or paper could be put in."]);
    if (again.length) pdf.para([`The same form also stands in ${again.join(", ")}.`]);
    pdf.para(["The buyer's other pages, like the terms and the specification, are not in here. " + (whole.length ? "This buyer asks for the whole document back: " : "Many tenders want every page back: then ") + "put these pages in their place in the full document."], 0, "", 4);
    const files = docs.filter((d) => !d.id.includes(".") || d.forms.length || checklist.some((c) => c.file === d.id));
    pdf.para([{ text: "The files: ", bold: true }, files.map((d) => `${d.id} ${print(d.title)}`).join("; ") + "."], 0, "", 4);
    const shut = docs.filter((d) => d.problem);
    if (shut.length) pdf.para([{ text: "Not read, so look at these yourself: ", bold: true }, shut.map((d) => `${d.id} ${print(d.title)}`).join("; ") + "."]);
    return pdf;
  };

  const addForms = (pdf: FormPdf) => {
    for (const p of pages) {
      pdf.picturePage(p.picture, p.width, p.height);
      if (write) for (const w of p.written) for (const l of w.lines) pdf.at(l.x, l.y, l.text, { size: w.size });
    }
  };
  const addPapers = (pdf: FormPdf) => {
    for (const i of inside) for (const p of i.pages) pdf.picturePage(p.picture, p.width, p.height);
  };
  const base = `bid-pack-${(plain(line(input.tender.number, 60) || line(input.tender.title, 60)).toLowerCase().replace(/ /g, "-") || "tender").slice(0, 50)}`;
  const heavy = (list: { picture: Uint8Array }[]) => list.reduce((sum, p) => sum + p.picture.length, 0);
  const papersHeavy = heavy(inside.flatMap((i) => i.pages));
  const files: PackFile[] = [];
  const split = heavy(pages) + papersHeavy > MOST_BYTES - 200_000;
  const main = cover(split && inside.length ? "The papers are in a second file, beside this one." : undefined);
  addForms(main);
  if (!split) addPapers(main);
  files.push({ name: `${base}.pdf`, bytes: main.bytes(`Bid pack ${bidNumber}`.trim()) });
  if (split && inside.length) {
    const second = new FormPdf();
    second.y = 56;
    second.at(MARGIN, second.y, "Bid pack: the papers", { size: 16, bold: true });
    second.y += 30;
    for (const i of inside) second.para([`${i.label} (${print(i.name)})`], 14, "\u2022", 2);
    addPapers(second);
    files.push({ name: `${base}-papers.pdf`, bytes: second.bytes(`Papers for bid ${bidNumber}`.trim()) });
  }
  for (const f of files) if (f.bytes.length > 10 * 1024 * 1024) throw new PackError("The pack is larger than a chat takes. Tell the owner; nothing was made.");

  return {
    files,
    said: {
      pages_of_forms: pages.length,
      typed_on_forms: write && shown.size > 0,
      ...(hand ? { by_hand: { ...hand, note: write ? "The owner said typed is fine." : "The tender wants its forms filled in by hand, so nothing was typed on them; the pack says what to write where. Only if the owner says that typed is fine, make it again with typed." } } : {}),
      person_does: yours.map((y) => ({ form: y.form, does: y.does })),
      ...(whole.length ? { whole_document: whole.map((w) => `${w.what} (${cite(w)})`) } : {}),
      ...(checklist.some(isDate) ? { tell_the_owner: checklist.filter(isDate).slice(0, 6).map((c) => `${c.need} (${cite(c)}): "${c.words.slice(0, 200)}"`) } : {}),
      ...(twoWays ? { two_ways_of_points: twoWays.map((w) => `${w.what} (${cite(w)})`) } : {}),
      still_open: stillOpen,
      missing: papers.filter((p) => !ready(p)).map((p) => ({ paper: p.need, state: p.state, must: p.must })),
      left_open: [...open.keys()].map((f) => FIELD_WORDS[f]),
      ...(wants.references && !references.length ? { ask_references: "The buyer looks at earlier jobs, and none are known. Ask the owner for them once: the client, the work, the year, what it was worth and who to call. Give them back as references." } : {}),
      ...(wants.people && !people.length ? { ask_people: "The buyer looks at who does the work, and nobody is known. Ask the owner once for each person's name, role and experience. Give them back as people." } : {}),
      ...(Object.values(proven).includes("") ? { no_paper_shows: Object.entries(proven).filter(([, by]) => !by).map(([f]) => FIELD_WORDS[f as FactField]) } : {}),
      ...(score ? { points: { buyer: score.points, ...(score.minimums.length ? { at_least: score.minimums.map((m) => (m.part ? `${m.needs} for ${m.part}` : m.needs)) } : {}), ...(score.guessed ? { your_guess: score.expect } : {}), ...(score.guessed < score.lines.length ? { no_guess_for: score.lines.filter((l) => l.expect === undefined).map((l) => l.need) } : {}), ...(score.minimums.some((m) => m.below) ? { below: "By your guess it stays below what the buyer wants. Tell the owner, and which lines have the most points to win." } : {}) } } : {}),
      ...(docs.some((d) => d.problem) ? { not_read: docs.filter((d) => d.problem).map((d) => `${d.id} ${d.title}`) } : {}),
    },
  };
}

/** What no paper answers: when it closes, the briefing and how to hand in. */
const isDate = (c: CheckItem) => ["closing", "briefing", "hand_in"].includes(c.kind);

/** The form a line of the checklist speaks of, like "SBD 4", so it isn't named twice. */
function formNamed(item: CheckItem): string {
  return item.kind === "form" ? (/\b[SM]BD ?\d{1,2}(\.\d)?/i.exec(item.need)?.[0] ?? "") : "";
}
