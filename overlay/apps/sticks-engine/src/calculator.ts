// Calculator (Ray 2026-12-04: "I still want stick to be dumb at maths ... it reach a calculator each time it wants
// to do maths"). A Stick never works a number out in its head: every sum, VAT, percentage, payroll figure or date gap
// goes through this tool. Exact arithmetic: numbers are fractions of big integers, so 0.1 + 0.2 is 0.3 and money
// never drifts. Only the final answer is rounded (half away from zero, the way money is rounded on invoices).
//
// Expression grammar: numbers with a decimal point (write 1200.50; commas only separate function arguments,
// underscores may group thousands), + - * / ^ (whole-number powers), ( ), a postfix % (15% = 0.15), and the functions
// round(x, places), min(a, ...), max(a, ...), abs(x), sum(...), count(...), length("text"). Dates: today(tz) (the company's time zone by default),
// working_days_between(a, b), add_working_days(d, n), is_working_day(d) (weekends and the company country's holidays), and days_between("2026-01-01", "2026-03-01") and
// add_days("2026-01-31", 30) (calendar days, UTC).

export class CalcError extends Error {}

type R = { n: bigint; d: bigint };

const gcd = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a;
};
const mk = (n: bigint, d: bigint): R => {
  if (d === 0n) throw new CalcError("division by zero");
  if (d < 0n) [n, d] = [-n, -d];
  const g = gcd(n, d) || 1n;
  return { n: n / g, d: d / g };
};
const add = (a: R, b: R) => mk(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a: R, b: R) => mk(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a: R, b: R) => mk(a.n * b.n, a.d * b.d);
const div = (a: R, b: R) => mk(a.n * b.d, a.d * b.n);
const cmp = (a: R, b: R) => {
  const x = a.n * b.d - b.n * a.d;
  return x < 0n ? -1 : x > 0n ? 1 : 0;
};
const isInt = (a: R) => a.d === 1n;

function pow(a: R, b: R): R {
  if (!isInt(b)) throw new CalcError("powers must be whole numbers");
  if (b.n > 1000n || b.n < -1000n) throw new CalcError("power too large");
  let e = b.n < 0n ? -b.n : b.n;
  let out: R = { n: 1n, d: 1n };
  while (e-- > 0n) out = mul(out, a);
  return b.n < 0n ? div({ n: 1n, d: 1n }, out) : out;
}

/** Rounds half away from zero to `places` decimals. */
export function roundTo(a: R, places: number): R {
  const s = 10n ** BigInt(places);
  const neg = a.n < 0n;
  const abs = neg ? -a.n : a.n;
  const q = (abs * s * 2n + a.d) / (2n * a.d);
  return mk(neg ? -q : q, s);
}

/** Decimal text of a fraction, exact when it terminates, else rounded to `maxPlaces` (trailing zeros trimmed). */
export function toDecimal(a: R, maxPlaces = 10): string {
  const r = roundTo(a, maxPlaces);
  const neg = r.n < 0n;
  const abs = neg ? -r.n : r.n;
  const s = 10n ** BigInt(maxPlaces);
  const scaled = (abs * s) / r.d;
  const whole = scaled / s;
  let frac = (scaled % s).toString().padStart(maxPlaces, "0").replace(/0+$/, "");
  const text = frac ? `${whole}.${frac}` : `${whole}`;
  return neg && text !== "0" ? `-${text}` : text;
}

/** Fixed decimals (for money: places 2 gives "1150.00"). */
export function toFixed(a: R, places: number): string {
  const r = roundTo(a, places);
  const neg = r.n < 0n;
  const abs = neg ? -r.n : r.n;
  const s = 10n ** BigInt(places);
  const scaled = (abs * s) / r.d;
  const whole = (scaled / s).toString();
  const text = places ? `${whole}.${(scaled % s).toString().padStart(places, "0")}` : whole;
  return neg && /[1-9]/.test(text) ? `-${text}` : text;
}

const parseSigned = (t: string): R => (t.startsWith("-") ? ((r) => mk(-r.n, r.d))(parseNumber(t.slice(1))) : parseNumber(t));

function parseNumber(text: string): R {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new CalcError(`not a number: ${text}`);
  const frac = m[2] ?? "";
  return mk(BigInt(m[1]! + frac), 10n ** BigInt(frac.length));
}

const DAY_MS = 86_400_000;

/** Easter Sunday (UTC ms) by the anonymous Gregorian algorithm. */
function easter(y: number): number {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(y, month - 1, day);
}

/**
 * South African public holidays for a year (Public Holidays Act): fixed days, Good Friday and Family Day, and a holiday
 * on a Sunday moves to the Monday. One-off days the President declares (such as election days) are not known here.
 */
export function saPublicHolidays(y: number): Map<string, string> {
  const out = new Map<string, string>();
  const put = (t: number, name: string) => out.set(new Date(t).toISOString().slice(0, 10), name);
  const fixed: Array<[number, number, string]> = [
    [1, 1, "New Year's Day"], [3, 21, "Human Rights Day"], [4, 27, "Freedom Day"], [5, 1, "Workers' Day"],
    [6, 16, "Youth Day"], [8, 9, "National Women's Day"], [9, 24, "Heritage Day"], [12, 16, "Day of Reconciliation"],
    [12, 25, "Christmas Day"], [12, 26, "Day of Goodwill"],
  ];
  for (const [m, d, name] of fixed) {
    const t = Date.UTC(y, m - 1, d);
    put(t, name);
    if (new Date(t).getUTCDay() === 0) put(t + DAY_MS, `${name} (observed)`);
  }
  const es = easter(y);
  put(es - 2 * DAY_MS, "Good Friday");
  put(es + DAY_MS, "Family Day");
  return out;
}

/** Public holiday rule sets by ISO country code. Add a country's function here (the US entity is coming). */
export const HOLIDAYS: Record<string, (year: number) => Map<string, string>> = { ZA: saPublicHolidays };

/** Where the calculation happens: the company's country and time zone (company-locale.ts). */
export type CalcContext = { country?: string | null; timeZone?: string | null };

const holidaysFor = (ctx: CalcContext) => (ctx.country ? HOLIDAYS[ctx.country] : undefined);

const holidayName = (t: number, ctx: CalcContext) => {
  const d = new Date(t);
  return holidaysFor(ctx)?.(d.getUTCFullYear()).get(d.toISOString().slice(0, 10));
};

const isWorkingDay = (t: number, ctx: CalcContext) => {
  const wd = new Date(t).getUTCDay();
  return wd !== 0 && wd !== 6 && !holidayName(t, ctx);
};

/** Today's date (YYYY-MM-DD) and time (HH:MM) in a time zone; UTC when none is known. */
export function clock(tz: unknown = "UTC", at: Date = new Date()): { date: string; time: string; weekday: string; tz: string } {
  const zone = typeof tz === "string" && tz.trim() ? tz.trim() : "UTC";
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-GB", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "long", hourCycle: "h23" }).formatToParts(at);
  } catch {
    throw new CalcError(`unknown time zone: ${zone}`);
  }
  const g = (k: string) => parts.find((p) => p.type === k)?.value ?? "";
  return { date: `${g("year")}-${g("month")}-${g("day")}`, time: `${g("hour")}:${g("minute")}`, weekday: g("weekday"), tz: zone };
}

let nowForTests: (() => Date) | undefined;
/** Tests pin "now" so today() is deterministic. */
export function setNowForTests(f: (() => Date) | undefined): void {
  nowForTests = f;
}
function parseDate(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new CalcError(`dates are written YYYY-MM-DD: ${s}`);
  const t = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!);
  const d = new Date(t);
  if (d.getUTCMonth() !== +m[2]! - 1 || d.getUTCDate() !== +m[3]!) throw new CalcError(`no such date: ${s}`);
  return t;
}

type Tok = { k: "num" | "str" | "id" | "op"; v: string };
type V = R | string;

const MAX_LEN = 2000;

function tokenize(src: string): Tok[] {
  if (src.length > MAX_LEN) throw new CalcError("expression too long");
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < src.length && /[0-9._]/.test(src[j]!)) j++;
      out.push({ k: "num", v: src.slice(i, j).replace(/_/g, "") });
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const j = src.indexOf(ch, i + 1);
      if (j === -1) throw new CalcError("unclosed quote");
      out.push({ k: "str", v: src.slice(i + 1, j) });
      i = j + 1;
      continue;
    }
    if (/[a-z_]/i.test(ch)) {
      let j = i;
      while (j < src.length && /[a-z_0-9]/i.test(src[j]!)) j++;
      out.push({ k: "id", v: src.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    if ("+-*/^%(),×÷".includes(ch)) {
      out.push({ k: "op", v: ch === "×" ? "*" : ch === "÷" ? "/" : ch });
      i++;
      continue;
    }
    throw new CalcError(`unexpected character: ${ch}`);
  }
  return out;
}

const num = (v: V): R => {
  if (typeof v === "string") throw new CalcError("a date or text cannot be used as a number here");
  return v;
};

function call(name: string, args: V[], ctx: CalcContext): V {
  switch (name) {
    case "round": {
      if (args.length < 1 || args.length > 2) throw new CalcError("round(x, places)");
      const p = args[1] === undefined ? 0 : Number(toDecimal(num(args[1])));
      if (!Number.isInteger(p) || p < 0 || p > 20) throw new CalcError("round places must be 0 to 20");
      return roundTo(num(args[0]!), p);
    }
    case "min":
    case "max": {
      if (!args.length) throw new CalcError(`${name} needs at least one number`);
      return args.map(num).reduce((a, b) => ((cmp(a, b) < 0) === (name === "min") ? a : b));
    }
    case "abs": {
      const a = num(args[0] ?? (() => { throw new CalcError("abs(x)"); })());
      return a.n < 0n ? mk(-a.n, a.d) : a;
    }
    case "days_between": {
      if (args.length !== 2 || typeof args[0] !== "string" || typeof args[1] !== "string") throw new CalcError('days_between("YYYY-MM-DD", "YYYY-MM-DD")');
      return mk(BigInt(Math.round((parseDate(args[1]) - parseDate(args[0])) / DAY_MS)), 1n);
    }
    case "add_days": {
      if (args.length !== 2 || typeof args[0] !== "string") throw new CalcError('add_days("YYYY-MM-DD", days)');
      const n = num(args[1]!);
      if (!isInt(n)) throw new CalcError("add_days takes whole days");
      return new Date(parseDate(args[0]) + Number(n.n) * DAY_MS).toISOString().slice(0, 10);
    }
    case "today": {
      if (args.length > 1 || (args[0] !== undefined && typeof args[0] !== "string")) throw new CalcError('today() or today("Time/Zone")');
      return clock(args[0] ?? ctx.timeZone ?? "UTC", nowForTests?.() ?? new Date()).date;
    }
    case "working_days_between": {
      // Working days after the first date up to and including the second (Mon-Fri, not public holidays of the company country).
      if (args.length !== 2 || typeof args[0] !== "string" || typeof args[1] !== "string") throw new CalcError('working_days_between("YYYY-MM-DD", "YYYY-MM-DD")');
      const a = parseDate(args[0]), b = parseDate(args[1]);
      if (Math.abs(b - a) > 3660 * DAY_MS) throw new CalcError("range too long");
      const sign = b >= a ? 1 : -1;
      let n = 0;
      for (let t = a + sign * DAY_MS; sign > 0 ? t <= b : t >= b; t += sign * DAY_MS) if (isWorkingDay(t, ctx)) n++;
      return mk(BigInt(sign * n), 1n);
    }
    case "add_working_days": {
      if (args.length !== 2 || typeof args[0] !== "string") throw new CalcError('add_working_days("YYYY-MM-DD", days)');
      const n = num(args[1]!);
      if (!isInt(n) || n.n > 2500n || n.n < -2500n) throw new CalcError("add_working_days takes whole days, at most 2500");
      let t = parseDate(args[0]);
      let left = Number(n.n < 0n ? -n.n : n.n);
      const step = n.n < 0n ? -DAY_MS : DAY_MS;
      while (left > 0) {
        t += step;
        if (isWorkingDay(t, ctx)) left--;
      }
      return new Date(t).toISOString().slice(0, 10);
    }
    case "is_working_day": {
      if (args.length !== 1 || typeof args[0] !== "string") throw new CalcError('is_working_day("YYYY-MM-DD")');
      const t = parseDate(args[0]);
      const holiday = holidayName(t, ctx);
      return isWorkingDay(t, ctx) ? "yes" : holiday ? `no: ${holiday}` : "no: weekend";
    }
    case "count": {
      // Counts the arguments (e.g. invoice amounts pasted from a record) so a Stick never counts by eye.
      return mk(BigInt(args.length), 1n);
    }
    case "sum": {
      return args.map(num).reduce(add, { n: 0n, d: 1n });
    }
    case "length": {
      if (args.length !== 1 || typeof args[0] !== "string") throw new CalcError('length("text")');
      return mk(BigInt([...args[0]].length), 1n);
    }
    default:
      throw new CalcError(`unknown function: ${name}`);
  }
}

function parse(tokens: Tok[], ctx: CalcContext): V {
  let p = 0;
  const peek = () => tokens[p];
  const eat = (v: string) => {
    if (peek()?.v !== v) throw new CalcError(`expected ${v}`);
    p++;
  };
  const expr = (): V => {
    let a = term();
    while (peek()?.k === "op" && (peek()!.v === "+" || peek()!.v === "-")) {
      const op = tokens[p++]!.v;
      const b = term();
      a = op === "+" ? add(num(a), num(b)) : sub(num(a), num(b));
    }
    return a;
  };
  const term = (): V => {
    let a = unary();
    while (peek()?.k === "op" && (peek()!.v === "*" || peek()!.v === "/")) {
      const op = tokens[p++]!.v;
      const b = unary();
      a = op === "*" ? mul(num(a), num(b)) : div(num(a), num(b));
    }
    return a;
  };
  const unary = (): V => {
    if (peek()?.k === "op" && (peek()!.v === "-" || peek()!.v === "+")) {
      const op = tokens[p++]!.v;
      const a = num(unary());
      return op === "-" ? mk(-a.n, a.d) : a;
    }
    return power();
  };
  const power = (): V => {
    const base = postfix();
    if (peek()?.k === "op" && peek()!.v === "^") {
      p++;
      return pow(num(base), num(unary()));
    }
    return base;
  };
  const postfix = (): V => {
    let a = atom();
    while (peek()?.k === "op" && peek()!.v === "%") {
      p++;
      a = div(num(a), { n: 100n, d: 1n });
    }
    return a;
  };
  const atom = (): V => {
    const t = tokens[p++];
    if (!t) throw new CalcError("expression ended early");
    if (t.k === "num") return parseNumber(t.v);
    if (t.k === "str") return t.v;
    if (t.k === "op" && t.v === "(") {
      const v = expr();
      eat(")");
      return v;
    }
    if (t.k === "id") {
      eat("(");
      const args: V[] = [];
      if (peek()?.v !== ")") {
        args.push(expr());
        while (peek()?.v === ",") {
          p++;
          args.push(expr());
        }
      }
      eat(")");
      return call(t.v, args, ctx);
    }
    throw new CalcError(`unexpected ${t.v}`);
  };
  const v = expr();
  if (p !== tokens.length) throw new CalcError(`unexpected ${tokens[p]!.v}`);
  return v;
}

export type CalcResult = { expression: string; result: string; exact?: string; note?: string };

/** Works out an expression. `places` fixes the decimals of the answer (2 for money); left out, up to 10 decimals. */
export function calculate(expression: unknown, places?: unknown, ctx: CalcContext = {}): CalcResult {
  if (typeof expression !== "string" || !expression.trim()) throw new CalcError("expression is required");
  if (places !== undefined && places !== null && !(Number.isInteger(places) && (places as number) >= 0 && (places as number) <= 20)) {
    throw new CalcError("places must be a whole number from 0 to 20");
  }
  const v = parse(tokenize(expression), ctx);
  const note = noteFor(expression, ctx, typeof v === "string" ? v : undefined);
  if (typeof v === "string") return note ? { expression, result: v, note } : { expression, result: v };
  const result = typeof places === "number" ? toFixed(v, places) : toDecimal(v);
  const exact = toDecimal(v, 20);
  const out: CalcResult = exact === toDecimal(parseSigned(result), 20) ? { expression, result } : { expression, result, exact };
  return note ? { ...out, note } : out;
}

/** Says when a date answer rests on a guess: no company time zone, or no holiday list for the country. */
function noteFor(expression: string, ctx: CalcContext, result?: string): string | undefined {
  const notes: string[] = [];
  // Small-model harness: name the public holidays a working-day answer skipped, so the reply can say which.
  const rule = holidaysFor(ctx);
  if (/working_day/i.test(expression) && rule) {
    const dates = [...expression.matchAll(/\d{4}-\d{2}-\d{2}/g), ...(result ?? "").matchAll(/^\d{4}-\d{2}-\d{2}$/g)].map((m) => m[0]).sort();
    if (dates.length) {
      const from = dates[0]!;
      const to = dates[dates.length - 1]!;
      const skipped: string[] = [];
      for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) {
        for (const [d, name] of rule(y)) if (d >= from && d <= to) skipped.push(`${d} ${name}`);
      }
      if (skipped.length) notes.push(`Public holidays in this range (skipped): ${skipped.sort().join("; ")}. Name each of them in your answer.`);
    }
  }
  if (/\btoday\s*\(\s*\)/i.test(expression) && !ctx.timeZone) notes.push("The company's time zone is not set in Pulsar, so today is in UTC.");
  if (/working_day/i.test(expression) && !holidaysFor(ctx)) {
    notes.push(`Public holidays are not known for ${ctx.country ?? "this company's country"}; only weekends were skipped. Check the local holidays.`);
  }
  return notes.length ? notes.join(" ") : undefined;
}

export function calculatorPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Calculator", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      "/internal/calc": {
        post: {
          operationId: "calculate",
          summary:
            "Work out any number, date or count: sums, totals, VAT, discounts, percentages, payroll, averages, today's date, deadlines and working days. Always use this instead of working a number out yourself, even for simple sums, and never guess today's date. Operators + - * / ^ ( ) and a postfix % (15% = 0.15); functions round(x, places), min, max, abs, sum(a, b, ...), count(a, b, ...), length(\"text\"), today() or today(\"Time/Zone\"), days_between(\"YYYY-MM-DD\", \"YYYY-MM-DD\"), add_days(\"YYYY-MM-DD\", n), working_days_between(a, b), add_working_days(\"YYYY-MM-DD\", n), is_working_day(\"YYYY-MM-DD\") (working days skip weekends and the company country's public holidays). Pass places 2 for money.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["expression"],
                  properties: {
                    stick_id: { type: "string", description: "This Stick's id" },
                    thread_id: { type: "string", description: "The chat, if the id is not known" },
                    expression: { type: "string", description: "For example (1200 + 350.50) * 15% or days_between(\"2026-11-01\", \"2026-12-04\")" },
                    places: { type: "integer", description: "Decimals in the answer; 2 for money" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "{ expression, result } and exact when rounding changed the value" } },
        },
      },
    },
  };
}
