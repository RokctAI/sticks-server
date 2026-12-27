// Number guard (small-model harness, Ray 2026-12-11). The rule "never do maths in your head" sits in every Stick's
// instructions, but a small model still writes worked-out figures in explanations (a payroll example, a PO total).
// The harness checks instead of trusting: when a run ends, every number in the Stick's reply must be one the person
// wrote, one in its instructions (rates, rebates, thresholds it was trained with), one a tool returned, or a small
// count, a year or a round figure. Anything else was worked out without the calculator, so the Stick is asked once
// to redo those figures with the calculate tool and send a corrected reply. The same check runs in the role evals
// (tests/test_role_evals.py uncalculated_numbers), which keeps the two in step.
//
// A figure is written as a person writes it, so it doesn't have to match letter by letter (agent queue item 982): a
// result of -90000 may read "short of R90,000", 23.684 may read "23.7", and 0.23684 may read "23.7%".
// A sum that is written out and right, from figures that were given, needs no calculator (allowRightSums).
// What a helper or another Stick reports counts only as far as they had it from somewhere themselves (items 810 and
// 1037; figure-sources.ts). What the Stick told the person on the way to its reply is checked as well.

const SPACES = /[\u00a0\u2007\u202f\u2009]/g;
const NUMBER = /(?<![\w.])-?R?\s?\d{1,3}(?:[ ,]\d{3}(?!\d))*(?:\d+)?(?:\.\d+)?%?/g;

/** Text quoted as code (an error message, a log line, a file name): copied, not worked out. */
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

/** A time of day (09:15, 14h30): nobody books it, so it is never sent back (Ray 2026-12-26: a second long answer, an
 *  approval and credits, for a clock time). A length of time in the same form is let through with it. */
const CLOCK = /(?<![\w.:])(?:[01]?\d|2[0-4])[:h][0-5]\d(?::[0-5]\d)?(?![\w:])/gi;

/** A number that is part of a name (Ray 2026-12-27: his brief came twice for the 365 in "Microsoft 365"): nobody works it
 *  out. Only after words that make such names: "Total 365" and "Office 4120" are amounts, and an R, a thousands space or
 *  comma, a percentage or a count behind it makes it one too. The live evals have the same list (tests/test_role_evals.py). */
const NAME_ENDS = String.raw`(?![\d.,]*\d|[ \t]?%|[ \t]\d{3}\b|[ \t]*[×x*+÷=][ \t]*R?\d|[ \t]+(?:per|each|times|rand|zar|usd|units?|items?|boxes|hours?|days?|sold|paid|km|kg|m2|m²)\b)`;
const NAMES = [
  // Products.
  String.raw`\b(?:Microsoft|MS|Office|Dynamics|Windows|Outlook|Teams|Business|Copilot|SharePoint)[ \t]365`,
  String.raw`\b(?:Boeing|Airbus|Peugeot|LaserJet|OfficeJet|DeskJet|PIXMA|EcoTank|Latitude|Inspiron|OptiPlex|RTX|GTX|Sage)[ \t](?:Pro[ \t])?\d{2,4}[a-z]{0,2}`,
  // Forms, laws, standards, versions and codes. "Act 75 of 2008", "section 12.4", "ISO 9001", "HTTP 404".
  String.raw`\b(?:ISO|IEC|IFRS|IAS|SANS|DIN|SOC|RFC|HTTP|ICAO|IATA|UN)[ \t-]\d{1,5}`,
  String.raw`\b(?:form|vorm|section|artikel|article|clause|klousule|regulation|regulasie|schedule|bylae|annexure|chapter|hoofstuk|page|bladsy|version|weergawe|error|status code)[ \t](?:no\.?[ \t]|nr\.?[ \t]|number[ \t])?\d{1,5}(?:\.\d{1,3}){0,3}`,
  String.raw`\b(?:Act|Wet)[ \t](?:No\.?[ \t]|Nr\.?[ \t])?\d{1,3}(?=[ \t](?:of|van)[ \t](?:19|20)\d\d)`,
  String.raw`\bv\d{1,3}(?:\.\d{1,3}){1,3}`,
  // Places: a room, a plan or a road by its number, inside a sentence; a street with its house number.
  String.raw`\b(?:in|at|to|from|outside|near|on|of|op|na|the|die)[ \t](?:Room|Kamer|Suite|Unit|Eenheid|Flat|Stand|Erf|Block|Blok|Floor|Gate|Hek|Platform|Route|Roete|Highway|Plan)[ \t]\d{1,4}`,
  String.raw`\b\d{1,4}[A-Z]?(?=(?:[ \t][A-Z][\w'’-]+){1,3}[ \t](?:Street|St|Road|Rd|Avenue|Ave|Drive|Lane|Close|Crescent|Boulevard|Straat|Weg|Laan|Rylaan)\b)`,
].map((name) => new RegExp(name + NAME_ENDS, /[A-Z]/.test(name.replace(/\\[a-zA-Z]/g, "")) ? "g" : "gi"));
const withoutNames = (text: string) => NAMES.reduce((t, name) => t.replace(name, " "), text);

/** A number as it stands in a text: its size without the sign, the decimals it was written with, and whether it is a percentage. */
type Figure = { size: number; decimals: number; percent: boolean };

/** Every number in the text; "R400k" and "2.3 million" written out. */
function figuresIn(text: string): Figure[] {
  // A tool's answer is often JSON, where a line break is written \n and would stick to the number after it.
  let t = text.replace(/\\[nrt]/g, " ").replace(SPACES, " ").replace(/\u2011/g, "-");
  t = t.replace(/(\d+(?:\.\d+)?)\s?k\b/g, (_m, n: string) => String(exact(Number(n) * 1000)));
  t = t.replace(/(\d+(?:\.\d+)?)\s?(?:m|million)\b/g, (_m, n: string) => String(exact(Number(n) * 1_000_000)));
  const out: Figure[] = [];
  for (const [written] of t.matchAll(NUMBER)) {
    const raw = written.replace(/[R\s,%]/g, "");
    const size = Math.abs(Number(raw));
    if (Number.isFinite(size)) out.push({ size, decimals: raw.split(".")[1]?.length ?? 0, percent: written.endsWith("%") });
  }
  return out;
}

/** Takes off what a computer's own arithmetic adds behind the fifteenth figure (1.1 x 1000 = 1100.0000000000002). */
const exact = (n: number) => Number(n.toPrecision(15));

/** The sizes of every number in the text. A percentage also counts as its fraction (7.5% allows 0.075), since the
 *  calculator works in fractions. */
export function numbersIn(text: string): Set<number> {
  const out = new Set<number>();
  for (const f of figuresIn(text)) {
    out.add(f.size);
    if (f.percent) out.add(exact(f.size / 100));
  }
  return out;
}

/** Whether one of the numbers is this one, or this one with more decimals, rounded right. */
const given = (size: number, decimals: number, numbers: Iterable<number>): boolean => {
  const half = 0.5 * 10 ** -decimals * (1 + 1e-9);
  for (const n of numbers) if (Math.abs(n - size) <= half) return true;
  return false;
};

/** Whether this figure may stand: it was given, or it is a small whole number, a year or a round hundred up to 1,000. */
function stands(f: Figure, allowed: Set<number>): boolean {
  const whole = Number.isInteger(f.size);
  if (f.percent) {
    if (f.size === 0 || f.size === 100 || given(exact(f.size / 100), f.decimals + 2, allowed)) return true;
    // A bare 12 somewhere (a day, a count) says nothing about 12%; 12.3 from the calculator does.
    return given(f.size, f.decimals, whole && f.size <= 31 ? [...allowed].filter((n) => !Number.isInteger(n)) : allowed);
  }
  if (whole && (f.size <= 31 || (f.size >= 1990 && f.size <= 2100) || (f.size <= 1000 && f.size % 100 === 0))) return true;
  return given(f.size, f.decimals, allowed);
}

/** What somebody else worked out and passed on (a helper's result, another Stick's message), and what they had to go
 *  by: their own sources, and what was passed on to them in turn. */
export type PassedOn = { text: string; sources: string[]; passedOn?: PassedOn[] };

/** The figures that these sources give. What was passed on gives only the figures that it had from somewhere itself. */
function allowedBy(sources: string[], passedOn: PassedOn[] = []): Set<number> {
  const allowed = new Set<number>();
  for (const s of sources) for (const n of numbersIn(s)) allowed.add(n);
  for (const p of passedOn) {
    const own = allowedBy(p.sources, p.passedOn);
    for (const m of p.text.matchAll(CODE)) for (const n of numbersIn(m[0])) allowed.add(n);
    for (const f of figuresIn(p.text)) {
      if (!stands(f, own)) continue;
      allowed.add(f.size);
      if (f.percent) allowed.add(exact(f.size / 100));
    }
  }
  return allowed;
}

const AMOUNT = String.raw`R?\s?\d{1,3}(?:[ ,]\d{3}(?!\d))*\d*(?:\.\d+)?%?`;
/** What stands between a number and the sign after it: "80 boxes x", "R8,000 (excl VAT) +". */
const UNIT = String.raw`(?:[ \t]+\(?(?!(?:x|of)\b)[a-z]+\)?){0,3}`;
const SUM = new RegExp(String.raw`(?<![\w.,])${AMOUNT}(?:${UNIT}[ \t]*(?:[×x*+÷/−–-]|of\b)[ \t]*${AMOUNT}){1,6}${UNIT}[ \t]*=[ \t]*${AMOUNT}`, "gi");
const PART = new RegExp(String.raw`([×x*+÷/−–-]|of\b)?[ \t]*(${AMOUNT})`, "gi");

/** What a sum comes to, times and over before plus and minus; "R10,000 + 15%" adds 15% of what stands before it. */
function comesTo(parts: { sign: string; figure: Figure }[]): number {
  const terms: { value: number; percent: boolean }[] = [];
  for (const { sign, figure } of parts) {
    const value = figure.percent ? figure.size / 100 : figure.size;
    const last = terms.at(-1);
    if (!last || /[+−–-]/.test(sign)) terms.push({ value: /[−–-]/.test(sign) ? -value : value, percent: figure.percent });
    else {
      last.value = /[÷/]/.test(sign) ? last.value / value : last.value * value;
      last.percent = false;
    }
  }
  return terms.reduce((sum, t, i) => (i && t.percent && !terms[0]!.percent ? sum * (1 + t.value) : sum + t.value), 0);
}

/** Adds the answer of each sum that is written out in the reply, when every number in it may stand and the answer is
 *  right: "80 x R100 = R8,000" needs no calculator to be believed, so it isn't sent back (seen in talks with a real
 *  model, 2026-12-27). A wrong answer is still caught. */
function allowRightSums(text: string, allowed: Set<number>): void {
  for (const [sum] of text.replace(/\*\*/g, "").replace(SPACES, " ").matchAll(SUM)) {
    const at = sum.lastIndexOf("=");
    const parts = [...sum.slice(0, at).matchAll(PART)].map((m) => ({ sign: m[1] ?? "", figure: figuresIn(m[2]!)[0]! }));
    const answer = figuresIn(sum.slice(at + 1))[0];
    // 1.15 is what 15% makes of one, when 15% was given.
    const known = ({ figure: f }: { figure: Figure }) => stands(f, allowed) || (f.size > 1 && f.size < 2 && allowed.has(exact(f.size - 1)));
    if (!answer || parts.some((p) => !p.figure) || !parts.every(known)) continue;
    const value = Math.abs(comesTo(parts));
    if (!Number.isFinite(value) || !given(answer.percent ? exact(answer.size / 100) : answer.size, answer.decimals + (answer.percent ? 2 : 0), [value])) continue;
    for (const p of parts) allowed.add(p.figure.size);
    allowed.add(exact(value));
  }
}

/** Numbers in the reply that nothing allowed, smallest first. What was passed on allows only the figures that its own
 *  sources allowed in turn. */
export function uncalculatedNumbers(reply: string, sources: string[], passedOn: PassedOn[] = []): string[] {
  const allowed = allowedBy(sources, passedOn);
  const said = withoutNames(reply.replace(CODE, " ").replace(CLOCK, " ").replace(SPACES, " "));
  allowRightSums(said, allowed);
  const bad = new Set<number>();
  for (const f of figuresIn(said)) if (!stands(f, allowed)) bad.add(f.size);
  return [...bad].sort((a, b) => a - b).map(String);
}

export const NUMBER_GUARD_MARKER = "[number check]";

/** The one follow-up a Stick gets when it gave figures that nobody worked out with the calculator: in its last reply, in
 *  what it said on the way to it, or both. What it said on the way can't be changed any more (a message the person has
 *  read stays as proof, Ray 2026-12-12), so its last reply says what it should have been. */
export function numberGuardPrompt(bad: { inReply: string[]; onTheWay?: string[]; passedOn?: string[] }): string {
  const { inReply, onTheWay = [], passedOn = [] } = bad;
  const from = "did not come from the calculate tool, the person, or your instructions";
  return [
    NUMBER_GUARD_MARKER,
    ...(inReply.length ? [`Your last reply has figures that ${from}: ${inReply.join(", ")}.`] : []),
    ...(onTheWay.length ? [`What you told the person while you were working has figures that ${from}: ${onTheWay.join(", ")}.`] : []),
    ...(passedOn.length ? [`Your subagent or another Stick gave ${passedOn.join(", ")} without a tool result that shows it, so its word is not enough.`] : []),
    `Work each of them out again with the calculate tool${inReply.length ? ", or leave a figure out and describe the method instead" : ""}.`,
    inReply.length
      ? "Then fix your last reply in place with correct_last_reply: the whole reply with those figures fixed, in plain words with no tool names and no sums as you typed them, and what_changed naming the figures. If they were all right, change nothing."
      : "If they were all right, change nothing. If one was wrong, fix your last reply in place with correct_last_reply: the whole reply, and what_changed naming the figure.",
    ...(onTheWay.length ? ["The earlier message can't be changed, so for each figure in it that was wrong the reply gets one line that says what it should have been."] : []),
    "Never send the whole reply again: the person already has it. Only if correct_last_reply changed nothing, say in one or two short sentences which figure was wrong and what it should be, and never mention this check. Otherwise answer with only NO_RESPONSE.",
  ].join(" ");
}

/** Whether this run's reply should get the check: not a run started by the check itself (one try only). The
 *  check arrives as a follow-up run's task prompt, not a chat message, so pass that prompt (and the last person's
 *  message, for older follow-ups). */
export function shouldGuard(...texts: string[]): boolean {
  return !texts.some((t) => t.startsWith(NUMBER_GUARD_MARKER));
}
