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
// What a helper reports counts only as far as the helper had it from somewhere itself (item 810; figure-sources.ts).

const SPACES = /[\u00a0\u2007\u202f\u2009]/g;
const NUMBER = /(?<![\w.])-?R?\s?\d{1,3}(?:[ ,]\d{3}(?!\d))*(?:\d+)?(?:\.\d+)?%?/g;

/** Text quoted as code (an error message, a log line, a file name): copied, not worked out. */
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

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

/** What somebody else worked out and passed on (a helper's result), and what they had to go by. */
export type PassedOn = { text: string; sources: string[] };

/** Numbers in the reply that nothing allowed, smallest first. What was passed on allows only the figures that its own
 *  sources allowed in turn. */
export function uncalculatedNumbers(reply: string, sources: string[], passedOn: PassedOn[] = []): string[] {
  const allowed = new Set<number>();
  for (const s of sources) for (const n of numbersIn(s)) allowed.add(n);
  for (const p of passedOn) {
    const own = new Set<number>(p.sources.flatMap((s) => [...numbersIn(s)]));
    for (const m of p.text.matchAll(CODE)) for (const n of numbersIn(m[0])) allowed.add(n);
    for (const f of figuresIn(p.text)) {
      if (!stands(f, own)) continue;
      allowed.add(f.size);
      if (f.percent) allowed.add(exact(f.size / 100));
    }
  }
  const bad = new Set<number>();
  for (const f of figuresIn(reply.replace(CODE, " "))) if (!stands(f, allowed)) bad.add(f.size);
  return [...bad].sort((a, b) => a - b).map(String);
}

export const NUMBER_GUARD_MARKER = "[number check]";

/** The one follow-up a Stick gets when its reply holds figures nobody worked out with the calculator. */
export function numberGuardPrompt(bad: string[], fromHelper: string[] = []): string {
  return [
    `${NUMBER_GUARD_MARKER} Your last reply has figures that did not come from the calculate tool, the person, or your instructions: ${bad.join(", ")}.`,
    ...(fromHelper.length ? [`Your subagent gave ${fromHelper.join(", ")} without a tool result that shows it, so its word is not enough.`] : []),
    "Work each of them out again with the calculate tool (show the expression), or leave a figure out and describe the method instead.",
    "Then fix your last reply in place with correct_last_reply: the whole reply with those figures fixed, and what_changed naming the figures.",
    "Only if correct_last_reply refuses, send the corrected reply in full, starting with \"Corrected:\". Do not mention this check.",
  ].join(" ");
}

/** Whether this run's reply should get the check: not a run started by the check itself (one try only). The
 *  check arrives as a follow-up run's task prompt, not a chat message, so pass that prompt (and the last person's
 *  message, for older follow-ups). */
export function shouldGuard(...texts: string[]): boolean {
  return !texts.some((t) => t.startsWith(NUMBER_GUARD_MARKER));
}
