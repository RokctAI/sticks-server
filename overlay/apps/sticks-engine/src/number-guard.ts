// Number guard (small-model harness, Ray 2026-12-11). The rule "never do maths in your head" sits in every Stick's
// instructions, but a small model still writes worked-out figures in explanations (a payroll example, a PO total).
// The harness checks instead of trusting: when a run ends, every number in the Stick's reply must be one the person
// wrote, one in its instructions (rates, rebates, thresholds it was trained with), one a tool returned, or a small
// count, a year or a round figure. Anything else was worked out without the calculator, so the Stick is asked once
// to redo those figures with the calculate tool and send a corrected reply. The same check runs in the role evals
// (tests/test_role_evals.py uncalculated_numbers), which keeps the two in step.

const SPACES = /[    ]/g;
const NUMBER = /(?<![\w.])-?R?\s?\d{1,3}(?:[ ,]\d{3}(?!\d))*(?:\d+)?(?:\.\d+)?%?/g;

/** Normalised decimal strings ("1500", "0.075") for every number in the text; "R400k" and "2.3 million" expanded.
 *  A percentage also counts as its fraction (7.5% allows 0.075), since the calculator works in fractions. */
export function numbersIn(text: string): Set<string> {
  let t = text.replace(SPACES, " ").replace(/‑/g, "-");
  t = t.replace(/(\d+(?:\.\d+)?)\s?k\b/g, (_m, n: string) => String(Number(n) * 1000));
  t = t.replace(/(\d+(?:\.\d+)?)\s?(?:m|million)\b/g, (_m, n: string) => String(Number(n) * 1_000_000));
  const out = new Set<string>();
  for (const m of t.matchAll(NUMBER)) {
    const raw = m[0].replace(/[R\s,%]/g, "");
    const n = Number(raw);
    if (!Number.isFinite(n)) continue;
    out.add(norm(n));
    if (m[0].endsWith("%")) out.add(norm(n / 100));
  }
  return out;
}

const norm = (n: number) => String(Number(n.toPrecision(15)));

/** Numbers in the reply that nothing allowed. Small whole numbers, years and round hundreds up to 1,000 pass. */
export function uncalculatedNumbers(reply: string, sources: string[]): string[] {
  const allowed = new Set<string>();
  for (const s of sources) for (const n of numbersIn(s)) allowed.add(n);
  const bad: string[] = [];
  // Text quoted as code (an error message, a log line, a file name) is copied, not worked out.
  for (const s of numbersIn(reply.replace(/```[\s\S]*?```|`[^`\n]*`/g, " "))) {
    const n = Number(s);
    const whole = Number.isInteger(n);
    if (allowed.has(s) || (whole && ((n >= 0 && n <= 31) || (n >= 1990 && n <= 2100) || (n <= 1000 && n % 100 === 0)))) continue;
    bad.push(s);
  }
  return bad.sort((a, b) => Number(a) - Number(b));
}

export const NUMBER_GUARD_MARKER = "[number check]";

/** The one follow-up a Stick gets when its reply holds figures it worked out itself. */
export function numberGuardPrompt(bad: string[]): string {
  return [
    `${NUMBER_GUARD_MARKER} Your last reply has figures that did not come from the calculate tool, the person, or your instructions: ${bad.join(", ")}.`,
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
