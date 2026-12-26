// The labour papers (Ray 2026-12-25: "So we need a labour law skill?"): a contract, a warning, an improvement plan, a
// hearing notice, a decision and a retrenchment letter for a South African employee. Plain code checks the facts, refuses
// what the law doesn't allow, and fills the paper in. The skill (skills/labour-law) holds the judgement and the steps; the
// figures come from the rules file of the skill's version in use, so going back a version takes both back.
//   - Nothing here signs, hands over or sends. The owner reads the paper, corrects it, signs it and explains it.
//   - The wording is our own. It follows the Code of Good Practice: Dismissal (Gazette 53294, 4 September 2025), the Basic
//     Conditions of Employment Act (s29 for the contract) and the LRA (s189 and s198B).
//   - What touches pregnancy, a union, a complaint and the like stops here until somebody who knows labour law has looked.
//   - Pulsar works out leave, notice and retrenchment pay for a real person. The contract only states the general rule,
//     because the Act says that it has to.
import { saPublicHolidays } from "./calculator.js";
import { FormPdf, printable, WIDTH } from "./form-pdf.js";

export const LABOUR_PLUGIN = "labour";
export const LABOUR_PATH = "/internal/labour/paper";
export const LABOUR_SKILL = "labour-law";

export type LabourRules = {
  country: string;
  minimum_wage: Array<{ from: string; before: string; hour: number }>;
  weeks_per_month: number;
  conditions: {
    hours_per_week: number;
    hours_per_day_up_to_five_days: number;
    hours_per_day_more_days: number;
    overtime_hours_per_week: number;
    overtime_rate: number;
    annual_leave_weeks: number;
    sick_leave_weeks: number;
    sick_leave_cycle_months: number;
    sick_leave_first_months_one_day_per: number;
    family_leave_days: number;
    notice_weeks: { first_six_months: number; to_a_year: number; to_a_year_farm_or_domestic: number; after_a_year: number };
  };
  fixed_term: { free_months: number; small_staff: number; new_business_staff: number; extra_pay_after_months: number; reasons: Record<string, string> };
  hearing_notice_days: number;
  warning_months: { written: number; final: number };
  ccma: { days: number; phone: string; site: string };
  large_retrenchment_staff: number;
};

export const KINDS = ["contract", "warning", "improvement_plan", "hearing_notice", "decision", "retrenchment_notice"] as const;
export type Kind = (typeof KINDS)[number];
export const LINKS = ["pregnancy_or_parental_leave", "union", "strike", "complaint_or_whistleblowing", "sick_leave", "discrimination_ground"] as const;
type Link = (typeof LINKS)[number];
const WAGE_PER = ["hour", "week", "month"] as const;
export const END_REASONS = ["stand_in", "busy_period", "training", "project", "work_visa", "season", "public_works", "outside_funding", "past_retirement", "trial", "other"] as const;
const HEARD = ["yes", "no", "did_not_come"] as const;
export const OUTCOMES = ["no_action", "written_warning", "final_warning", "dismissal_with_notice", "dismissal_without_notice"] as const;

export class LabourError extends Error {}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });
const str = (description?: string) => (description ? { type: "string", description } : { type: "string" });
const num = (description?: string) => (description ? { type: "number", description } : { type: "number" });
const yes = (description: string) => ({ type: "boolean", description });
const list = (description: string) => ({ type: "array", items: { type: "string" }, description });
const oneOf = (values: readonly string[], description?: string) => (description ? { type: "string", enum: [...values], description } : { type: "string", enum: [...values] });

/** What a Stick sees of the tool. Patch 0110 carries the same text to the engine's tool list; labour-paper.test.ts holds the two together. */
export const LABOUR_TOOL = {
  name: "labour_paper",
  description:
    "South African businesses: checks the facts and fills in a paper for an employee, never signed. Read the South African labour law skill (skill_read) first. Send only what the owner or a record says; leave out what nobody told you and it says what to ask. It answers ask, refused, advice or paper. With paper, the file is on your computer: attach it with attach_file.",
  inputSchema: obj(
    {
      kind: oneOf(KINDS),
      business_name: str("As at CIPC"),
      business_address: str("Street address"),
      signer: str("Name and role of who signs for the business"),
      employee: str("Full name"),
      job: str("Job title"),
      linked_to: { type: "array", items: { type: "string", enum: [...LINKS] }, description: "Not for a contract. Ask the owner whether any of these plays a part or came just before; an empty list means the owner said none" },
      checked_by: str("Only when the owner said so: who that knows labour law has looked at it and said go ahead"),
      start_date: str("contract: first day, YYYY-MM-DD"),
      place: str("contract: where they work. hearing_notice: where the hearing is"),
      duties: str("contract: what they do, in a sentence or two"),
      hours_per_week: num("contract: without meal breaks"),
      days_per_week: num("contract"),
      hours_text: str("contract: the days and times"),
      wage: num("contract: money for the ordinary hours, in rand, before deductions, without allowances, tips or anything in kind"),
      wage_per: oneOf(WAGE_PER),
      pay_day: str("contract: when it is paid"),
      other_pay: str("contract: allowances, commission, food or lodging and what each is worth; \"none\" when there is none"),
      deductions: str("contract: besides tax and UIF, what the employee agrees to have taken off; \"none\" when there is none"),
      council: str("contract: the bargaining council or sectoral determination of this trade; \"none\" only when the owner checked"),
      council_checked: yes("contract: wage, hours, leave and notice were held against that council's or determination's own rules"),
      farm_or_domestic: yes("contract: farm or domestic work"),
      staff: num("contract and retrenchment_notice: how many people work for the business"),
      probation_months: num("contract: 0 for none"),
      end_date: str("contract: only for a fixed term, YYYY-MM-DD"),
      end_reason: oneOf(END_REASONS, "contract: why the work itself ends"),
      end_reason_text: str("contract: that reason in the owner's words"),
      earlier_service: str("contract: earlier work that counts, or \"none\""),
      other_terms: list("contract: anything else both agreed"),
      level: oneOf(["written", "final"], "warning"),
      what_happened: str("warning, hearing_notice, decision: what, when and where, as facts, not as a judgement"),
      rule: str("warning, decision: the rule that was broken and how they knew it"),
      heard: oneOf(HEARD, "warning, improvement_plan, decision: did the employee get to answer before this? did_not_come only after a written notice"),
      their_answer: str("warning, improvement_plan, decision: what the employee said"),
      expected: str("warning, improvement_plan: what has to be different from now on"),
      valid_months: num("warning: leave out for the usual time"),
      shortfall: str("improvement_plan: what falls short, with examples"),
      support: str("improvement_plan: what help they get"),
      review_dates: list("improvement_plan: days on which you look at it together, YYYY-MM-DD"),
      hearing_date: str("hearing_notice, decision: YYYY-MM-DD"),
      hearing_time: str("hearing_notice"),
      led_by: str("hearing_notice, decision: who leads the hearing"),
      led_by_involved: yes("hearing_notice: that person saw it, was hurt by it or made the complaint"),
      suspended: yes("hearing_notice: stays home on full pay until the hearing"),
      decided_already: yes("hearing_notice, retrenchment_notice: true when the owner has already made up their mind"),
      outcome: oneOf(OUTCOMES, "decision"),
      reasons: str("decision: why, also why nothing less will do. retrenchment_notice: why the business may need fewer people"),
      last_day: str("decision: last working day, YYYY-MM-DD"),
      notice_text: str("decision: the notice period as Pulsar works it out, worked or paid"),
      how_many: num("retrenchment_notice"),
      jobs: str("retrenchment_notice: which jobs"),
      alternatives: str("retrenchment_notice: what was looked at to avoid it, and why not if not"),
      selection: str("retrenchment_notice: how it is chosen who, such as length of service or skills"),
      when: str("retrenchment_notice: when it would be"),
      severance: str("retrenchment_notice: what is proposed; Pulsar works out the least"),
      help: str("retrenchment_notice: help offered, such as time off to look for work"),
      rehire: str("retrenchment_notice: whether they are asked first when there is work again"),
      meeting: str("retrenchment_notice: day, time and place of the first talk"),
      union: str("retrenchment_notice: a union with members in those jobs, or \"none\""),
    },
    ["kind"],
  ),
};

export function labourPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Labour papers", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [LABOUR_PATH]: {
        post: {
          operationId: LABOUR_TOOL.name,
          summary: LABOUR_TOOL.description,
          requestBody: { required: true, content: { "application/json": { schema: LABOUR_TOOL.inputSchema } } },
          responses: { "200": { description: "ask, refused, advice or paper" } },
        },
      },
    },
  };
}

// ---- reading what the Stick sends --------------------------------------------------------------------------------------

type Facts = {
  kind: Kind;
  text: Record<string, string | undefined>;
  number: Record<string, number | undefined>;
  flag: Record<string, boolean | undefined>;
  list: Record<string, string[] | undefined>;
  linked_to?: Link[];
};

export type LabourAnswer =
  | { result: "ask"; ask: string[]; notes: string[] }
  | { result: "refused"; why: string[]; honest_road: string }
  | { result: "advice"; why: string; first: string }
  | { result: "paper"; kind: Kind; title: string; left_open: string[]; notes: string[]; paper: Block[] };

/** One piece of a paper. `field` is a line with an answer; without an answer it is left open for a pen. */
export type Block = { heading: string } | { para: string } | { item: string } | { field: string; answer?: string | undefined };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const tidy = (v: unknown, max = 1200): string | undefined => {
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const s = String(v).replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
  return s || undefined;
};
/** Ordinary words are printed without a mark that the fonts don't have; a name is never changed (see `nameLine`). */
const words = (s: string): string => {
  if (printable(s)) return s;
  const plain = s.normalize("NFD").replace(/\p{M}/gu, "").replace(/[\u2010-\u2012]/g, "-");
  return [...plain].map((ch) => (printable(ch) ? ch : " ")).join("").replace(/ +/g, " ").trim();
};
const NAMES = new Set(["employee", "business_name", "signer", "led_by"]);

const FIELDS = LABOUR_TOOL.inputSchema.properties as Record<string, { type: string; enum?: string[] }>;

export function readPaper(raw: unknown): Facts {
  if (!isRecord(raw)) throw new LabourError("Send the facts for the paper.");
  const kind = KINDS.find((k) => k === raw.kind);
  if (!kind) throw new LabourError(`kind is one of: ${KINDS.join(", ")}.`);
  const f: Facts = { kind, text: {}, number: {}, flag: {}, list: {} };
  for (const [name, field] of Object.entries(FIELDS)) {
    const v = raw[name];
    if (name === "kind" || v === undefined || v === null || v === "") continue;
    if (field.type === "number") {
      const n = typeof v === "number" ? v : Number(String(v).replace(/^R/i, "").replace(/[\s,]/g, ""));
      if (!Number.isFinite(n) || n < 0) throw new LabourError(`${name} is a plain number, for example 45.`);
      f.number[name] = n;
    } else if (field.type === "boolean") {
      if (typeof v !== "boolean") throw new LabourError(`${name} is true or false.`);
      f.flag[name] = v;
    } else if (field.type === "array") {
      if (!Array.isArray(v)) throw new LabourError(`${name} is a list.`);
      if (name === "linked_to") {
        const wrong = v.filter((x) => !(LINKS as readonly unknown[]).includes(x) && x !== "none");
        if (wrong.length) throw new LabourError(`linked_to holds only: ${LINKS.join(", ")}. An empty list means none of them.`);
        f.linked_to = LINKS.filter((l) => v.includes(l));
      } else f.list[name] = v.slice(0, 20).map((x) => tidy(x, 400)).filter((x): x is string => Boolean(x));
    } else {
      const s = tidy(v);
      if (s && field.enum && !field.enum.includes(s)) throw new LabourError(`${name} is one of: ${field.enum.join(", ")}.`);
      if (s) f.text[name] = NAMES.has(name) ? s.slice(0, 160) : words(s);
    }
  }
  return f;
}

// ---- checking it -------------------------------------------------------------------------------------------------------

const DAY = 86_400_000;
const isDay = (s: string | undefined): s is string => {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
};
const daysFrom = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const addMonths = (day: string, months: number): string => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
};
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const longDay = (day: string): string => `${Number(day.slice(8))} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
export const rand = (n: number): string => {
  const [whole, cents] = n.toFixed(2).split(".") as [string, string];
  return `R${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${cents}`;
};
/** The first ordinary day with the full notice before it, also when the paper is handed over tonight. */
const firstHearingDay = (today: string, noticeDays: number): string => {
  for (let at = Date.parse(today) + (noticeDays + 1) * DAY; ; at += DAY) {
    const d = new Date(at);
    const iso = d.toISOString().slice(0, 10);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !saPublicHolidays(d.getUTCFullYear()).has(iso)) return iso;
  }
};
const none = (s: string | undefined) => /^(none|no|nothing|n\/a)\.?$/i.test(s ?? "");
const stop = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);

const LINK_WORDS: Record<Link, string> = {
  pregnancy_or_parental_leave: "pregnancy or parental leave",
  union: "a union",
  strike: "a strike",
  complaint_or_whistleblowing: "a complaint, a case or whistleblowing",
  sick_leave: "being sick or injured",
  discrimination_ground: "a ground such as race, sex, religion, age, disability or HIV",
};
/** What the paper's own words speak of, also when linked_to leaves it out: a warning for coming late that says she is
 *  pregnant in the next line must not pass as an ordinary one. Too much only means that somebody looks at it first. */
const SPOKEN_OF: ReadonlyArray<readonly [Link, RegExp]> = [
  ["pregnancy_or_parental_leave", /\b(pregnan\w*|maternity|paternity|parental leave|miscarr\w*|expecting a (baby|child)|breast-?feed\w*)\b/i],
  ["union", /\b(trade union|labour union|the union|shop ?stewards?)\b/i],
  ["strike", /\b(on strike|strike action|went on strike|go-slow|picket\w*)\b/i],
  ["complaint_or_whistleblowing", /\b(whistle-?blow\w*|grievance|labour inspector|went to the ccma)\b/i],
  ["sick_leave", /\b(sick|sickness|illness|injur\w+|clinic|hospital|doctor'?s? note)\b/i],
  ["discrimination_ground", /\b(hiv|aids|disabilit\w+|disabled|too old|because of (his|her|their) (age|race|sex|religion|belief))\b/i],
];
const OWN_WORDS = ["what_happened", "their_answer", "shortfall", "reasons"] as const;
const linksOf = (f: Facts): Link[] => {
  const words = OWN_WORDS.map((name) => f.text[name] ?? "").join("\n");
  return LINKS.filter((l) => f.linked_to?.includes(l) || SPOKEN_OF.some(([link, says]) => link === l && says.test(words)));
};
const WHO_KNOWS = "Ask the CCMA (free), the trade's bargaining council, an employers' organisation or a labour lawyer.";

/** What a paper starts from. Pure: tested on fair and unfair made-up cases. Unfairness is looked for first, so that a
 *  refusal never hides behind a question that is still open. */
export function workOutPaper(f: Facts, rules: LabourRules, today: string): LabourAnswer {
  const t = f.text;
  const ask: string[] = [];
  const notes: string[] = [];
  const refused: string[] = [];
  let road = "";
  const need = (value: unknown, question: string) => {
    if (value === undefined || (Array.isArray(value) && !value.length)) ask.push(question);
  };
  const day = (name: string, question: string): string | undefined => {
    const v = t[name];
    if (v === undefined) ask.push(question);
    else if (!isDay(v)) ask.push(`Write ${name} as a day, such as 2026-12-28.`);
    else return v;
    return undefined;
  };

  // ---- what may not be done ----
  if (f.kind === "contract") {
    const c = rules.conditions;
    const hours = f.number.hours_per_week;
    const days = f.number.days_per_week;
    const start = isDay(t.start_date) ? t.start_date : today;
    if (hours === 0 || (days !== undefined && (days === 0 || days > 7))) throw new LabourError("hours_per_week is more than 0, and days_per_week is from 1 to 7.");
    if (hours !== undefined && hours > c.hours_per_week) refused.push(`${hours} ordinary hours a week is more than the ${c.hours_per_week} that the law allows.`);
    if (hours !== undefined && days !== undefined && hours <= c.hours_per_week) {
      const most = days > 5 ? c.hours_per_day_more_days : c.hours_per_day_up_to_five_days;
      if (hours / days > most) refused.push(`${hours} hours over ${days} days is more than ${most} hours a day, the most for ordinary hours on a ${days}-day week.`);
    }
    if (refused.length) road = `Bring the ordinary hours down. More work is overtime: only when they agree, at most ${c.overtime_hours_per_week} hours a week, at ${c.overtime_rate} times the pay.`;
    const wage = f.number.wage;
    const per = t.wage_per;
    const set = rules.minimum_wage.filter((w) => w.from <= start).at(-1) ?? rules.minimum_wage[0]!;
    if (start >= set.before) notes.push(`The lowest wage goes up every 1 March, and the one for ${start.slice(0, 4)} isn't known here: look it up at the Department of Employment and Labour before anybody signs.`);
    if (wage !== undefined && per !== undefined && (hours !== undefined || per === "hour")) {
      const hour = per === "hour" ? wage : wage / (hours! * (per === "month" ? rules.weeks_per_month : 1));
      if (hour < set.hour - 1e-6) {
        refused.push(`The wage comes to ${rand(Math.min(Math.round(hour * 100) / 100, set.hour - 0.01))} an hour. The lowest anybody may be paid is ${rand(set.hour)} an hour, also when they agree to less.`);
        const least = hours === undefined ? "" : `: for ${hours} hours a week that is ${rand(Math.ceil(set.hour * hours * 100) / 100)} a week, or ${rand(Math.ceil(set.hour * hours * rules.weeks_per_month * 100) / 100)} a month`;
        road = [road, `Pay at least ${rand(set.hour)} an hour in money${least}, or agree fewer hours. Transport, food, lodging, tips and bonuses don't count.`].filter(Boolean).join(" ");
      }
    }
    if (t.end_reason === "trial") {
      refused.push("A fixed term to try somebody out isn't allowed: the work itself has to end.");
      road = [road, "Make it a permanent contract with a probation period that fits the job. That is what probation is for."].filter(Boolean).join(" ");
    }
  } else if (f.kind === "warning" && t.heard === "no") {
    refused.push("The employee hasn't been able to give their side yet, so the warning wouldn't hold.");
    road = "Talk to them today, write down what they say, and decide after that.";
  } else if (f.kind === "hearing_notice") {
    if (f.flag.decided_already === true) {
      refused.push("The owner has already decided. A hearing after the decision isn't a hearing, and the dismissal would be unfair however bad the facts are.");
      road = "Leave the decision open, let somebody who wasn't involved lead the hearing if there is anybody, and decide only after the employee has spoken.";
    }
    if (isDay(t.hearing_date) && daysFrom(today, t.hearing_date) < rules.hearing_notice_days) {
      refused.push(`The hearing is on ${longDay(t.hearing_date)}. The employee needs at least ${rules.hearing_notice_days * 24} hours to prepare.`);
      const earliest = firstHearingDay(today, rules.hearing_notice_days);
      road = [road, `Hold it on ${longDay(earliest)} or later. If it is a risk to have them at work until then, they can stay home on full pay.`].filter(Boolean).join(" ");
    }
  } else if (f.kind === "decision") {
    const dismissal = t.outcome?.startsWith("dismissal");
    if (t.heard === "no") {
      refused.push(dismissal ? "There was no hearing: the employee couldn't give their side. Dismissing somebody without that is unfair." : "The employee couldn't give their side yet, so there is nothing to decide.");
      road = `Give a written notice first (kind hearing_notice), hold the hearing at least ${rules.hearing_notice_days * 24} hours later, and decide after it.`;
    }
    if (isDay(t.hearing_date) && t.hearing_date > today) {
      refused.push(`The hearing on ${longDay(t.hearing_date)} hasn't happened yet.`);
      road ||= "Write the decision after the hearing, with what the employee said in it.";
    }
    if (dismissal && isDay(t.last_day) && isDay(t.hearing_date) && t.last_day < t.hearing_date) {
      refused.push("The last working day lies before the hearing.");
      road ||= "The last day is the day of the decision or later.";
    }
  } else if (f.kind === "retrenchment_notice" && f.flag.decided_already === true) {
    refused.push("The owner has already decided who goes. The law wants the talks first, while it is still only a possibility.");
    road = "Send the letter as a possibility, talk with an open mind about how to avoid it, and decide after that. When it is really about how somebody works or behaves, use a warning, an improvement plan or a hearing.";
  }
  if (refused.length) return { result: "refused", why: refused, honest_road: road };

  // ---- what has to be looked at by somebody who knows ----
  const links = f.kind === "contract" ? [] : linksOf(f);
  if (links.length && !t.checked_by) {
    return {
      result: "advice",
      why: `This touches ${links.map((l) => LINK_WORDS[l]).join(" and ")}. If that is the reason, or looks like it, the law calls it automatically unfair, and it is the dearest mistake there is.`,
      first: `Hand the employee nothing yet. ${WHO_KNOWS} When they have said go ahead, send who it was in checked_by.`,
    };
  }
  if (f.kind === "retrenchment_notice" && (f.number.staff ?? 0) > rules.large_retrenchment_staff && !t.checked_by) {
    return { result: "advice", why: `With more than ${rules.large_retrenchment_staff} people in the business, extra rules can count, with at least 60 days of talks.`, first: `Send nothing yet. ${WHO_KNOWS} When they have said go ahead, send who it was in checked_by.` };
  }

  // ---- what is still missing ----
  need(t.business_name, "What is the business's full name?");
  need(t.signer, "Who signs for the business, and what is their role?");
  if (f.kind !== "retrenchment_notice") need(t.employee, "What is the employee's full name?");
  if (f.kind !== "contract" && f.linked_to === undefined) {
    ask.push("Does any of this play a part, or did it come just before: pregnancy or parental leave, a union or a strike, a complaint or a case by the employee, being sick or hurt, or race, sex, religion, age, disability or HIV? Ask the owner, don't guess. Send it as linked_to, an empty list when the owner says none.");
  }

  const paper: Block[] = [];
  let title = "";
  const open: string[] = [];

  if (f.kind === "contract") {
    title = "Contract of employment";
    need(t.business_address, "What is the business's street address?");
    need(t.job, "What is the job called?");
    need(t.duties, "What will they do, in a sentence or two?");
    need(t.place, "Where will they work?");
    const start = day("start_date", "On which day do they start?");
    need(f.number.hours_per_week, "How many ordinary hours a week, without meal breaks?");
    need(f.number.days_per_week, "How many days a week?");
    need(t.hours_text, "Which days, from when to when?");
    need(f.number.wage, "What is the wage for the ordinary hours, in money, before deductions?");
    need(t.wage_per, "Is that wage per hour, week or month?");
    need(t.pay_day, "On which day is it paid?");
    need(t.other_pay, "Is there anything on top, such as commission, an allowance, food or lodging, and what is it worth? (or none)");
    need(t.deductions, "Will anything besides tax and UIF be taken off? (or none)");
    need(t.earlier_service, "Did they work here before in a way that counts for their service? (or none)");
    need(t.council, "What does the business do, and does a bargaining council or a sectoral determination cover it? The CCMA or the council can say.");
    if (t.council && !none(t.council) && f.flag.council_checked !== true) ask.push(`Were wage, hours, leave and notice held against the rules of ${t.council}? They come first and often ask more.`);
    need(f.flag.farm_or_domestic, "Is it farm work or domestic work? Notice is longer there.");
    if (t.end_date === undefined && t.end_reason === undefined) need(f.number.probation_months, "Is there a probation period, and how many months? (0 for none)");
    let end: string | undefined;
    if (t.end_date !== undefined || t.end_reason !== undefined) {
      const ft = rules.fixed_term;
      end = day("end_date", "On which day does the fixed term end?");
      if (start && end && end <= start) ask.push("The end date lies before the start. Which one is right?");
      else if (start && end) {
        const long = end > addMonths(start, ft.free_months);
        if (long && f.number.staff === undefined) ask.push("How many people work for the business? It decides whether a fixed term this long needs a reason from the law's list.");
        const smallBusiness = f.number.staff !== undefined && f.number.staff < ft.small_staff;
        if (long && !smallBusiness) {
          if (!t.end_reason || !t.end_reason_text) ask.push(`Why does the work itself end? A fixed term longer than ${ft.free_months} months needs that reason in writing. If there isn't one, make the contract permanent.`);
          else if (t.end_reason === "other") notes.push("The reason for the fixed term isn't one that the law names. It can still be good, but have it checked first: if it doesn't hold, the employee counts as permanent.");
          if (t.end_reason === "busy_period" && end > addMonths(start, 12)) ask.push("A busy period counts for at most 12 months. Is the end date right?");
        }
        if (end > addMonths(start, ft.extra_pay_after_months)) notes.push(`After more than ${ft.extra_pay_after_months} months on one project, a week's pay for each full year is due when the contract ends.`);
        notes.push("Don't let the end date pass while they go on working, and don't keep renewing it: then they can expect to stay.");
      }
    }
    if ((f.number.probation_months ?? 0) > 6) notes.push(`${f.number.probation_months} months of probation is long. It has to be the time that this job really needs to judge somebody.`);
    if (f.list.other_terms?.length) notes.push("Read the extra terms again: one that takes away leave, notice, overtime pay, a hearing or the CCMA doesn't hold.");
    if (!ask.length) {
      const c = rules.conditions;
      const days = f.number.days_per_week!;
      const n = c.notice_weeks;
      const weeks = (k: number) => (k === 1 ? "one week" : `${["", "", "two", "three", "four"][k] ?? k} weeks`);
      const year = f.flag.farm_or_domestic ? n.to_a_year_farm_or_domestic : n.to_a_year;
      paper.push(
        { heading: "1. Who this is between" },
        { field: "Employer", answer: t.business_name },
        { field: "Address", answer: t.business_address },
        { field: "Employee", answer: t.employee },
        { field: "Identity or passport number" },
        { field: "Employee's address" },
        { heading: "2. The work" },
        { field: "Job", answer: t.job },
        { para: stop(t.duties!) },
        { field: "Place of work", answer: t.place },
        { field: "First day", answer: longDay(start!) },
        { para: none(t.earlier_service) ? "No earlier service counts." : `Earlier service that counts: ${stop(t.earlier_service!)}` },
      );
      if (end) paper.push({ para: `This is a contract for a fixed time. It ends on ${longDay(end)}${t.end_reason && rules.fixed_term.reasons[t.end_reason] ? `, because the employee ${rules.fixed_term.reasons[t.end_reason]}` : ""}.${t.end_reason_text ? ` ${stop(t.end_reason_text)}` : ""}` });
      else paper.push({ para: "The contract has no end date." });
      if (f.number.probation_months) paper.push({ para: `The first ${f.number.probation_months} month${f.number.probation_months === 1 ? "" : "s"} are probation. The employer says what is expected, helps where it is needed and looks at the work together with the employee. Before the employer ends the contract or makes the probation longer, the employee may give their side.` });
      const per = t.wage_per === "hour" ? "an hour" : t.wage_per === "week" ? "a week" : "a month";
      paper.push(
        { heading: "3. Hours" },
        { para: `Ordinary hours are ${f.number.hours_per_week} a week over ${days} day${days === 1 ? "" : "s"}: ${stop(t.hours_text!)}` },
        { para: `Overtime is only worked when both agree, at most ${c.overtime_hours_per_week} hours a week, and is paid at ${c.overtime_rate} times the ordinary pay. Work on a Sunday or a public holiday is paid as the Basic Conditions of Employment Act says.` },
        { heading: "4. Pay" },
        { para: `The wage is ${rand(f.number.wage!)} ${per} before deductions, paid ${stop(t.pay_day!)} A payslip comes with every payment.` },
        { para: none(t.other_pay) ? "There is no other pay, in money or in kind." : `On top of the wage: ${stop(t.other_pay!)}` },
        { para: `Tax and UIF are taken off as the law says. ${none(t.deductions) ? "Nothing else is taken off unless the employee agrees in writing." : `The employee also agrees to: ${stop(t.deductions!)}`}` },
        { heading: "5. Leave" },
        { item: `Yearly leave: ${c.annual_leave_weeks * days} working days (${c.annual_leave_weeks} weeks) on full pay in every 12 months.` },
        { item: `Sick leave: ${c.sick_leave_weeks * days} working days in every ${c.sick_leave_cycle_months} months. In the first six months, one day for every ${c.sick_leave_first_months_one_day_per} days worked. The employer may ask for a doctor's note after more than two days in a row, or when it is the third time in eight weeks.` },
        ...(days >= 4 ? [{ item: `Family responsibility leave: ${c.family_leave_days} days a year after four months of work, when a child is sick or a close relative dies.` }] : []),
        { item: "Leave for a new child: as the law gives it on that day. The employee says so in writing at least four weeks before, if they can." },
        { heading: "6. Ending it" },
        { para: `Either side may end the contract in writing. Notice is ${weeks(n.first_six_months)} in the first six months, ${weeks(year)} from six months to a year, and ${weeks(n.after_a_year)} from a year on.` },
        { para: "The employer ends it only for a fair reason and after hearing the employee. On the last day the employee gets the pay and leave that are still due, and a certificate of service." },
        { heading: "7. Other rules" },
        { para: none(t.council) ? "No bargaining council or sectoral determination covers this work, as far as the employer knows. The Basic Conditions of Employment Act does." : `This work falls under: ${stop(t.council!)} Where those rules or the law give more than this contract, the employee gets more.` },
        ...(f.list.other_terms ?? []).map((x) => ({ item: stop(words(x)) })),
        { para: "A change to this contract is agreed by both and put on paper. Both keep a signed copy." },
      );
      notes.push("Next: register the employee for UIF and with the Compensation Fund, and record them in Pulsar.");
    }
  } else if (f.kind === "warning") {
    title = t.level === "final" ? "Final written warning" : "Written warning";
    need(t.level, "Is it a written warning or a final one? Was there an earlier warning for the same kind of thing that still counts?");
    need(t.what_happened, "What happened, when and where?");
    need(t.rule, "Which rule was broken, and how did the employee know it?");
    need(t.heard, "Did the employee give their side before the warning? (heard)");
    need(t.their_answer, "What did the employee say?");
    need(t.expected, "What has to be different from now on?");
    const usual = t.level === "final" ? rules.warning_months.final : rules.warning_months.written;
    const months = f.number.valid_months ?? usual;
    if (months > rules.warning_months.final || months === 0) ask.push(`A warning usually counts for ${rules.warning_months.written} months, and a final one for ${rules.warning_months.final}. Why ${months}?`);
    if (!ask.length) {
      paper.push(
        { field: "Employer", answer: t.business_name },
        { field: "Employee", answer: t.employee },
        ...(t.job ? [{ field: "Job", answer: t.job }] : []),
        { heading: "What happened" },
        { para: stop(t.what_happened!) },
        { heading: "The rule" },
        { para: stop(t.rule!) },
        { heading: "What the employee said" },
        { para: stop(t.their_answer!) },
        { heading: "From now on" },
        { para: stop(t.expected!) },
        { para: `This ${t.level === "final" ? "is a final warning. It" : "warning"} counts for ${months} month${months === 1 ? "" : "s"} from the day it is signed. ${t.level === "final" ? "If something like this happens again in that time, there will be a hearing, and it can end in dismissal." : "If something like this happens again in that time, a final warning or a hearing can follow."}` },
        { para: "Signing shows that the employee got this paper, not that they agree with it." },
      );
      notes.push("The paper is dated when the owner signs it. Never give it an earlier date.");
    }
  } else if (f.kind === "improvement_plan") {
    title = "Plan to improve work";
    need(t.expected, "What is the standard for this work, in things you can see or count?");
    need(t.shortfall, "What falls short, with examples and days?");
    need(t.support, "What help do they get: training, somebody who shows them, better tools?");
    need(f.list.review_dates, "On which days will you look at it together?");
    if (t.heard === undefined || t.heard === "no" || !t.their_answer) ask.push("What does the employee say about it? Talk first: there may be a reason, such as tools, training or illness. (heard and their_answer)");
    const dates = f.list.review_dates ?? [];
    if (dates.some((d) => !isDay(d))) ask.push("Write each review date as a day, such as 2027-01-15.");
    else if (dates.some((d) => d <= today)) ask.push("A review date has passed already. Which day is right?");
    else if (dates.length && daysFrom(today, [...dates].sort().at(-1)!) < 14) notes.push("The whole plan is shorter than two weeks. It has to be long enough for this work to really get better.");
    if (!ask.length) {
      paper.push(
        { field: "Employer", answer: t.business_name },
        { field: "Employee", answer: t.employee },
        ...(t.job ? [{ field: "Job", answer: t.job }] : []),
        { heading: "What the work needs" },
        { para: stop(t.expected!) },
        { heading: "What falls short now" },
        { para: stop(t.shortfall!) },
        { heading: "What the employee said" },
        { para: stop(t.their_answer!) },
        { heading: "The help" },
        { para: stop(t.support!) },
        { heading: "When we look at it together" },
        ...[...dates].sort().map((d) => ({ item: longDay(d) })),
        { para: "At the last one the employer says whether the work is up to standard. If it isn't, the employee may give their side before anything is decided. Dismissal is possible then, and other work or more time is looked at first." },
      );
    }
  } else if (f.kind === "hearing_notice") {
    title = "Notice of a disciplinary hearing";
    need(t.what_happened, "What is the employee said to have done, when and where? Enough detail that they can answer it.");
    const on = day("hearing_date", "On which day is the hearing?");
    need(t.hearing_time, "At what time?");
    need(t.place, "Where is it?");
    need(t.led_by, "Who leads the hearing? Somebody who wasn't involved, if there is anybody.");
    need(f.flag.led_by_involved, "Did the person who leads it see it, get hurt by it or make the complaint?");
    need(f.flag.suspended, "Does the employee stay at work until then, or home on full pay because being there is a risk?");
    need(f.flag.decided_already, "Has the owner made up their mind already? It has to be open until the employee has spoken.");
    if (f.flag.led_by_involved === true) notes.push(`${t.led_by ?? "The person who leads it"} was involved. Find somebody else to lead it if you can: a partner, another manager, or somebody from outside. In a very small business it can be the owner, but then write down why nobody else could.`);
    if (on && daysFrom(today, on) === rules.hearing_notice_days) notes.push(`This day only works when the employee gets the paper today, before ${t.hearing_time ?? "the hour of the hearing"}: they need at least ${rules.hearing_notice_days * 24} hours. Otherwise make it ${longDay(firstHearingDay(today, rules.hearing_notice_days))}.`);
    if (!ask.length) {
      paper.push(
        { field: "Employer", answer: t.business_name },
        { field: "Employee", answer: t.employee },
        ...(t.job ? [{ field: "Job", answer: t.job }] : []),
        { para: "You are asked to come to a hearing about what is written below. Nothing has been decided." },
        { heading: "What it is about" },
        { para: stop(t.what_happened!) },
        { heading: "When and where" },
        { field: "Day", answer: longDay(on!) },
        { field: "Time", answer: t.hearing_time },
        { field: "Place", answer: t.place },
        { field: "Led by", answer: t.led_by },
        { heading: "What you may do" },
        { item: "Give your side, and show or bring anything that helps you." },
        { item: "Bring a colleague or a shop steward to help you." },
        { item: "Call witnesses, and ask questions to the employer's witnesses." },
        { item: "Speak in a language you are comfortable in. Tell us before the hearing if you need somebody to interpret." },
        { item: "Say what you think should happen, if it is found that a rule was broken." },
        { item: "Ask for another day if you have a good reason, or for more time to prepare." },
        { para: "If you don't come and don't say why, the hearing can go on without you. One possible outcome is dismissal." },
        ...(f.flag.suspended ? [{ para: "Until the hearing you stay home on full pay. This is not a punishment. Please stay reachable." }] : []),
      );
    }
  } else if (f.kind === "decision") {
    title = "Decision after a hearing";
    const dismissal = t.outcome?.startsWith("dismissal");
    const on = day("hearing_date", "On which day was the hearing?");
    need(t.led_by, "Who led the hearing?");
    need(t.heard, "Did the employee give their side, or did they not come after a written notice? (heard)");
    need(t.what_happened, "What was found to have happened?");
    if (t.heard !== "did_not_come") need(t.their_answer, "What did the employee say, also about what should happen?");
    need(t.outcome, "What does the owner decide? That is theirs, not yours.");
    if (t.outcome && t.outcome !== "no_action") {
      need(t.rule, "Which rule was broken, and how did the employee know it?");
      need(t.reasons, dismissal ? "Why can't they go on working together, and why won't a warning do? Think of years of service, earlier warnings, and what others got for the same thing." : "What are the reasons for this outcome?");
    }
    let last: string | undefined;
    if (dismissal) {
      last = day("last_day", "What is the last working day?");
      if (t.outcome === "dismissal_with_notice") need(t.notice_text, "What notice does Pulsar work out, and is it worked or paid?");
      else notes.push("No notice is only for something so serious that it can't go on for another day. If that isn't sure, give notice.");
      notes.push(`Have it looked at before the owner signs. ${WHO_KNOWS}`);
      notes.push("On the last day: pay, leave that is still due, a certificate of service, and the UIF papers.");
    }
    if (!ask.length) {
      const what: Record<string, string> = {
        no_action: "Nothing further happens. This goes into the file as closed.",
        written_warning: `You get a written warning. It counts for ${rules.warning_months.written} months from the day this is signed.`,
        final_warning: `You get a final written warning. It counts for ${rules.warning_months.final} months from the day this is signed. If something like this happens again in that time, it can end in dismissal after another hearing.`,
        dismissal_with_notice: `Your employment ends. Your last working day is ${last ? longDay(last) : ""}. Notice: ${stop(t.notice_text ?? "")}`,
        dismissal_without_notice: `Your employment ends without notice, because of how serious this is. Your last working day is ${last ? longDay(last) : ""}.`,
      };
      paper.push(
        { field: "Employer", answer: t.business_name },
        { field: "Employee", answer: t.employee },
        ...(t.job ? [{ field: "Job", answer: t.job }] : []),
        { field: "Hearing", answer: `${longDay(on!)}, led by ${printable(t.led_by!) ? t.led_by : words(t.led_by!)}` },
        { heading: "What was found" },
        { para: stop(t.what_happened!) },
        ...(t.rule ? [{ para: `The rule: ${stop(t.rule)}` }] : []),
        { heading: "What the employee said" },
        { para: t.heard === "did_not_come" ? `The employee got a written notice and didn't come.${t.their_answer ? ` ${stop(t.their_answer)}` : ""}` : stop(t.their_answer!) },
        { heading: "The decision" },
        { para: what[t.outcome!]! },
        ...(t.reasons ? [{ para: `Why: ${stop(t.reasons)}` }] : []),
      );
      if (dismissal) {
        paper.push(
          { heading: "If you don't agree" },
          { para: `You may take this to the CCMA, or to the bargaining council of this trade if it has one, within ${rules.ccma.days} days of the dismissal. The CCMA is free: ${rules.ccma.phone}, ${rules.ccma.site}.` },
          { para: "You still get the pay and leave that are due to you, and a certificate of service." },
        );
      } else if (t.outcome !== "no_action") paper.push({ para: "If you don't agree, say so in writing, and it is kept with this paper. You may also ask the CCMA for advice." });
    }
  } else {
    title = "Notice of possible retrenchment";
    need(t.reasons, "Why may the business need fewer people? Money, new technology or a new way of working, with the facts that show it.");
    need(f.number.how_many, "How many people could it touch?");
    need(t.jobs, "Which jobs?");
    need(t.alternatives, "What was looked at to avoid it, such as shorter hours, no overtime or other work, and why isn't that enough?");
    need(t.selection, "How would it be chosen who? Length of service, skills or qualifications are fair.");
    need(t.when, "When would it be?");
    need(t.severance, "What would be paid? Pulsar works out the least; more is allowed.");
    need(t.help, "What help do you offer, such as time off to look for work?");
    need(t.rehire, "Would they be asked first when there is work again?");
    need(t.meeting, "When and where is the first talk?");
    need(t.union, "Is there a union with members in those jobs? Then the letter goes to the union. (or none)");
    if (t.union && none(t.union)) need(t.employee, "Who is this letter for? Everybody it could touch gets their own.");
    need(f.number.staff, "How many people work for the business?");
    need(f.flag.decided_already, "Has the owner decided already, or is it really still open?");
    if (!ask.length) {
      paper.push(
        { field: "Employer", answer: t.business_name },
        { field: "To", answer: none(t.union) ? t.employee : t.union },
        { para: "The business may have to let people go. Nothing has been decided. We want to talk with you about how to avoid it, and we will think seriously about what you propose." },
        { heading: "1. Who it could touch" },
        { para: `${f.number.how_many} of the ${f.number.staff} people: ${stop(t.jobs!)}` },
        { heading: "2. Why" },
        { para: stop(t.reasons!) },
        { heading: "3. What we looked at to avoid it" },
        { para: stop(t.alternatives!) },
        { heading: "4. How it would be chosen who" },
        { para: stop(t.selection!) },
        { heading: "5. When" },
        { para: stop(t.when!) },
        { heading: "6. What would be paid" },
        { para: stop(t.severance!) },
        { heading: "7. Help" },
        { para: stop(t.help!) },
        { heading: "8. Work again later" },
        { para: stop(t.rehire!) },
        { heading: "9. The first talk" },
        { para: stop(t.meeting!) },
        { para: "Bring your questions and ideas. You may ask for information that helps you to answer, and you may answer in writing." },
      );
      notes.push("Every person it could touch gets their own letter, unless there is a union or an agreement that says who is spoken to.");
      notes.push("Write down what was said at each talk, and answer every proposal, also when it is no.");
    }
  }
  if (ask.length) return { result: "ask", ask, notes };

  for (const [k, label] of [["employee", "the employee's name"], ["business_name", "the business's name"], ["signer", "who signs"], ["led_by", "who leads the hearing"]] as const) {
    const name = t[k];
    if (name && !printable(name)) {
      open.push(label);
      notes.push(`Letters in ${label} can't be printed: that line is open, and somebody writes it in with a pen.`);
    }
  }
  if (t.checked_by) notes.push(`The owner says that ${t.checked_by} looked at it.`);
  if (f.kind === "contract") open.push("identity or passport number and address of the employee");
  open.push("signatures and dates");
  return { result: "paper", kind: f.kind, title, left_open: open, notes, paper: [...paper, ...signing(f)] };
}

const SIGNATURES = "Signatures";
/** The last part of every paper: signatures, a copy, and how it was explained. All of it is left open. */
function signing(f: Facts): Block[] {
  const out: Block[] = [{ heading: SIGNATURES }, { field: `For the employer (${f.text.signer})` }, { field: "Date" }];
  if (f.kind === "retrenchment_notice") return [...out, { field: "Received by" }, { field: "Date" }];
  return [
    ...out,
    { field: f.kind === "contract" ? "Employee" : "Employee (received a copy)" },
    { field: "Date" },
    { field: "Explained to the employee by, and in which language" },
    ...(f.kind === "contract" ? [] : [{ field: "If the employee won't sign: name and signature of a witness" }]),
  ];
}

// ---- the paper ---------------------------------------------------------------------------------------------------------

/** The paper as a PDF with the answers in it, unsigned. */
export function labourPdf(answer: Extract<LabourAnswer, { result: "paper" }>): Uint8Array {
  const doc = new FormPdf();
  (doc as { size: number }).size = 10.5;
  doc.centred(answer.title, { bold: true, size: 15 });
  doc.y += 14;
  const label = 190;
  let afterTable = false;
  for (const b of answer.paper) {
    if (afterTable && !("field" in b)) doc.y += 7;
    afterTable = "field" in b;
    if ("heading" in b) {
      // A heading never stands alone at the foot of a page, and the signatures stay together.
      doc.need(b.heading === SIGNATURES ? 230 : 48);
      doc.y += 5;
      doc.para([{ text: words(b.heading), bold: true }], 0, "", 4);
    } else if ("para" in b) doc.para([words(b.para)], 0, "", 6);
    else if ("item" in b) doc.para([words(b.item)], 16, "•", 3);
    else {
      const said = b.answer && printable(b.answer) ? b.answer : "";
      const name = words(b.field);
      if (said) doc.table([label, WIDTH - label], [[name, said]], { bold: [0] });
      else doc.table([label, WIDTH - label], [[name, ""]], { bold: [0], minHeights: [28] });
    }
  }
  return doc.bytes(answer.title);
}

/** The file's name on the Stick's computer, without anything a path could trip over. */
export function labourFileName(title: string, employee: string | undefined, today: string): string {
  const safe = (employee ?? "").replace(/[^\p{L}\p{N} -]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return `${title}${safe ? ` ${safe}` : ""} ${today} not signed.pdf`;
}

/** What the Stick gets back for a paper: the file, what is left open and what to say. The text itself isn't repeated. */
export function paperReply(answer: Extract<LabourAnswer, { result: "paper" }>, file: string) {
  const { paper: _paper, ...rest } = answer;
  return { ...rest, file, next: "Attach the file with attach_file. It is not signed: the owner reads it, corrects it, signs it, and explains it to the employee, who gets a copy." };
}
