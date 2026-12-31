// What a person could mark on a bid before Sticks had a pack of its own (Ray 2026-12-28: "marking and completing"):
// whether a paper proves each fact on the forms, what the bid may score against the buyer's own points, and the business's
// references and people. Plain code does the marking and the sums. The points and the minimum are the buyer's, held
// against the page they stand on; what the bid may get of them is the Stick's guess and is always called that.
import type { TenderDoc } from "./tender-files.js";
import type { CheckItem, HeldPaper } from "./tender-pack.js";
import { plain, type FactField, type Facts } from "./tender-forms.js";

/** Facts that a certificate or a report can show. Nobody proves a phone number to a buyer. */
const PROVABLE: readonly FactField[] = ["name", "trading_name", "registration_number", "vat_number", "csd_number", "street_address", "postal_address"];
const squash = (t: string) => plain(t).replace(/ /g, "");
const noEnding = (t: string) => plain(t).replace(/ (PTY|PROPRIETARY)?\s?(LTD|LIMITED|CC|INC|NPC)$/, "").replace(/ PTY$/, "");

export type PaperText = { paper: HeldPaper; text: string };
/** The first paper that shows a fact, by its name; "" when papers were read and none does. Only the facts that count. */
export function provenBy(facts: Facts, papers: readonly PaperText[]): Partial<Record<FactField, string>> {
  const out: Partial<Record<FactField, string>> = {};
  for (const field of PROVABLE) {
    const value = facts[field];
    if (!value) continue;
    const shows = (text: string) => {
      const wanted = field === "name" || field === "trading_name" ? noEnding(value) : field === "csd_number" ? value.replace(/\D/g, "") : squash(value);
      if (wanted.replace(/ /g, "").length < 4) return false;
      if (field === "street_address" || field === "postal_address") {
        const there = new Set(plain(text).split(" "));
        return plain(value).split(" ").every((w) => there.has(w));
      }
      return squash(text).includes(wanted.replace(/ /g, ""));
    };
    const by = papers.filter((p) => shows(p.text));
    const best = by.find((p) => !p.paper.expired) ?? by[0];
    out[field] = best ? `${best.paper.label}${best.paper.expired ? ", which is out of date" : ""}` : "";
  }
  return out;
}

/** The points a line of the checklist gives, when its own words hold that number. */
export function pointsIn(points: unknown, words: string): number | undefined {
  const n = Number(points);
  if (!Number.isFinite(n) || n <= 0 || n > 1000) return undefined;
  return (words.match(/\d+(?:[.,]\d+)?/g) ?? []).some((d) => Number(d.replace(",", ".")) === n) ? n : undefined;
}

export type Minimum = { part?: string; needs: string; points: number; expect: number; below: boolean };
export type Score = {
  lines: { need: string; where: { file: string; page?: number }; points: number; expect?: number; why: string; part?: string }[];
  /** All of the buyer's points on the list, and what the Stick guesses this bid gets of those it gave a guess for. */
  points: number;
  expect: number;
  guessed: number;
  /** The lowest scores the buyer accepts: of everything, or of one part ("each envelope needs 75%"). One that is missed puts the bid out. */
  minimums: Minimum[];
};
const inPercent = (item: CheckItem) => new RegExp(`(^|\\D)${String(item.points).replace(".", "[.,]")}\\s*(%|per\\s?cent)`, "i").test(item.words);
const samePart = (a?: string, b?: string) => plain(a ?? "") === plain(b ?? "");
export function scoreOf(checklist: readonly CheckItem[]): Score | undefined {
  const lines = checklist.filter((c) => c.kind === "score" && c.points).map((c) => ({ need: c.need, where: { file: c.file, ...(c.page ? { page: c.page } : {}) }, points: c.points!, ...(c.expect !== undefined ? { expect: c.expect } : {}), why: c.why ?? "", ...(c.part ? { part: c.part } : {}) }));
  if (!lines.length) return undefined;
  const sum = (list: number[]) => Math.round(list.reduce((a, b) => a + b, 0) * 100) / 100;
  const minimums = checklist.filter((c) => c.kind === "minimum" && c.points).map((c): Minimum => {
    const of = c.part && lines.some((l) => samePart(l.part, c.part)) ? lines.filter((l) => samePart(l.part, c.part)) : lines;
    const percent = inPercent(c);
    const points = percent ? sum([(sum(of.map((l) => l.points)) * c.points!) / 100]) : c.points!;
    const expect = sum(of.map((l) => l.expect ?? 0));
    return { ...(c.part ? { part: c.part } : {}), needs: percent ? `${c.points}%` : String(c.points), points, expect, below: of.every((l) => l.expect !== undefined) && expect < points };
  });
  return { lines, points: sum(lines.map((l) => l.points)), expect: sum(lines.map((l) => l.expect ?? 0)), guessed: lines.filter((l) => l.expect !== undefined).length, minimums };
}

/**
 * Some documents carry more than one way of claiming preference points: today's specific goals beside an old form for
 * ownership or a certificate under an ordinance of 1939 (Musina 18-2025/26 has all three). Only one counts, but a form
 * that is left out can put a bid out. The ways that stand there, when there are two or more.
 */
const WAYS: readonly [string, RegExp][] = [
  ["specific goals", /\bSPECIFIC GOALS\b|\bPREFERENTIAL PROCUREMENT REGULATIONS 2022\b/],
  ["an older form for ownership", /\bHDI EQUITY\b|\bEQUITY OWNERSHIP\b|\bNEP NOP\b|\bPOINTS OUT OF 20\b|\bPREFERENTIAL PROCUREMENT REGULATIONS 2001\b/],
  ["a certificate under the ordinance of 1939", /\bORDINANCE (\d+ OF )?1939\b|\bLOCAL GOVERNMENT ORDINANCE\b/],
];
export function twoWaysOfPoints(docs: readonly TenderDoc[]): { what: string; file: string; page?: number }[] | undefined {
  const found = WAYS.flatMap(([what, is]) => {
    for (const doc of docs) for (const [page, text] of doc.texts) if (is.test(plain(text))) return [{ what, file: doc.id, ...(doc.pages ? { page } : {}) }];
    return [];
  });
  return found.length > 1 ? found : undefined;
}

export const REFERENCE_FIELDS = ["client", "work", "year", "worth", "contact"] as const;
export const PERSON_FIELDS = ["name", "role", "experience"] as const;
export type Reference = Partial<Record<(typeof REFERENCE_FIELDS)[number], string>>;
export type Person = Partial<Record<(typeof PERSON_FIELDS)[number], string>>;
/** What the owner told of earlier jobs and of who does the work, kept for the next bid. */
export type Work = { references?: Reference[]; people?: Person[] };
const MOST_ROWS = 12;

/** Whether the owner wrote it: every word of it, in one message. */
export const wrote = (value: string, messages: readonly string[]): boolean => {
  const words = plain(value).split(" ").filter(Boolean);
  return words.length > 0 && messages.some((m) => {
    const there = new Set(plain(m).split(" "));
    return words.every((w) => there.has(w)) || squash(m).includes(words.join(""));
  });
};

/** Rows as a Stick gave them: only what the owner wrote stays, and a row without its first field goes. */
export function toldRows<K extends string>(raw: unknown, fields: readonly K[], messages: readonly string[]): { rows: Partial<Record<K, string>>[]; dropped: string[] } | undefined {
  if (raw === undefined || raw === null) return undefined;
  const rows: Partial<Record<K, string>>[] = [];
  const dropped: string[] = [];
  for (const one of (Array.isArray(raw) ? raw : [raw]).slice(0, MOST_ROWS) as Record<string, unknown>[]) {
    const row: Partial<Record<K, string>> = {};
    for (const field of fields) {
      const value = typeof one?.[field] === "string" || typeof one?.[field] === "number" ? String(one[field]).replace(/\s+/g, " ").trim().slice(0, 160) : "";
      if (!value) continue;
      if (wrote(value, messages)) row[field] = value;
      else dropped.push(`${field}: ${value.slice(0, 60)}`);
    }
    if (row[fields[0]!]) rows.push(row);
  }
  return { rows, dropped };
}

/** What the documents ask of the business's past and people, so that the owner is asked when nothing is known. */
const ASKS_REFERENCES = /\bREFERENCES?( LETTERS?)?\b|\bSIMILAR (WORKS?|PROJECTS?|CONTRACTS?)\b|\bTRACK RECORD\b|\b(COMPANY|BIDDERS?|PREVIOUS|RELEVANT|PAST) EXPERIENCE\b/;
const ASKS_PEOPLE = /\bKEY (PERSONNEL|STAFF|PERSONS?)\b|\bCVS?\b|\bCURRICULUM VITAE\b|\bPROJECT (TEAM|MANAGER|LEADER)\b/;
export const asksFor = (checklist: readonly CheckItem[]): { references: boolean; people: boolean } => {
  const said = checklist.map((c) => plain(`${c.need} ${c.words}`));
  return { references: said.some((w) => ASKS_REFERENCES.test(w)), people: said.some((w) => ASKS_PEOPLE.test(w)) };
};
