// The labour papers on made-up employees, fair and unfair. The rules are the ones of the skill's version in use
// (skills/labour-law), so a new version is tested here before it ships.
import { describe, expect, it } from "vitest";
import { sticksTools } from "../../../packages/adapters/src/tools/builtin-sticks.tool-definition.ts";
import { type Block, END_REASONS, KINDS, LABOUR_TOOL, LabourError, type LabourAnswer, type LabourRules, labourFileName, labourPdf, LINKS, paperReply, readPaper, workOutPaper } from "./labour-paper.js";
import { PLATFORM_SKILLS } from "./skills.generated.js";

const skill = PLATFORM_SKILLS.find((s) => s.key === "labour-law")!;
const active = skill.versions.find((v) => v.version === skill.current)!;
const rules = active.rules as LabourRules;
const TODAY = "2026-12-25";

const base = { business_name: "Limpopo River Catering (Pty) Ltd", business_address: "12 Made-up Street, Musina, 0900", signer: "Thandi Mokoena, director", employee: "Sipho Dlamini", job: "Kitchen assistant" };
const PAPERS = {
  contract: {
    ...base, kind: "contract", start_date: "2027-01-04", place: "12 Made-up Street, Musina", duties: "Prepares food and keeps the kitchen clean", hours_per_week: 45, days_per_week: 5,
    hours_text: "Monday to Friday, 08:00 to 18:00 with an hour for lunch", wage: 6200, wage_per: "month", pay_day: "on the last working day of the month", other_pay: "none", deductions: "none",
    council: "Sectoral Determination 14: Hospitality", council_checked: true, farm_or_domestic: false, probation_months: 3, earlier_service: "none",
  },
  warning: { ...base, kind: "warning", level: "written", linked_to: [], what_happened: "On 21 December 2026 he came at 10:30 instead of 08:00 without calling", rule: "Work starts at 08:00; it is in the house rules he signed", heard: "yes", their_answer: "The taxi broke down", expected: "Be at work at 08:00, or call before that" },
  improvement_plan: { ...base, kind: "improvement_plan", linked_to: [], expected: "Every plate leaves the kitchen within 15 minutes", shortfall: "On 14 and 16 December 2026 orders took more than 30 minutes", support: "A week beside the head cook", heard: "yes", their_answer: "Nobody showed me the new menu", review_dates: ["2027-02-05", "2027-01-15"] },
  hearing_notice: { ...base, kind: "hearing_notice", linked_to: [], what_happened: "On 23 December 2026 at 16:00 you took two trays of meat to your car without asking", hearing_date: "2026-12-30", hearing_time: "10:00", place: "The office", led_by: "Pieter Botha, partner", led_by_involved: false, suspended: true, decided_already: false },
  decision: { ...base, kind: "decision", linked_to: [], hearing_date: "2026-12-24", led_by: "Pieter Botha, partner", heard: "yes", what_happened: "On 20 December 2026 two trays of meat were taken without asking", their_answer: "I meant to pay later", rule: "Nothing leaves the kitchen without the manager's word", outcome: "dismissal_with_notice", reasons: "He works alone with the stock and hid the trays", last_day: "2027-01-22", notice_text: "four weeks, worked" },
  retrenchment_notice: { ...base, kind: "retrenchment_notice", linked_to: [], reasons: "Two of three big customers stopped in November", how_many: 2, jobs: "kitchen assistants", alternatives: "Shorter weeks save half of what is needed", selection: "Length of service", when: "End of February 2027 at the earliest", severance: "One week's pay for each full year", help: "Paid time off for interviews", rehire: "Yes, for twelve months", meeting: "6 January 2027 at 14:00 in the office", union: "none", staff: 9, decided_already: false },
} as const;
type Name = keyof typeof PAPERS;

const go = (name: Name, change: Record<string, unknown> = {}, today = TODAY): LabourAnswer => workOutPaper(readPaper({ ...PAPERS[name], ...change }), rules, today);
const paper = (name: Name, change: Record<string, unknown> = {}, today = TODAY) => {
  const a = go(name, change, today);
  if (a.result !== "paper") throw new Error(`expected a paper, got ${JSON.stringify(a)}`);
  return a;
};
const refusal = (name: Name, change: Record<string, unknown>) => {
  const a = go(name, change);
  if (a.result !== "refused") throw new Error(`expected a refusal, got ${JSON.stringify(a)}`);
  expect(a.honest_road.length).toBeGreaterThan(20);
  return a.why.join(" ");
};
const asked = (name: Name, change: Record<string, unknown>) => {
  const a = go(name, change);
  if (a.result !== "ask") throw new Error(`expected a question, got ${JSON.stringify(a)}`);
  return a.ask.join(" ");
};
const said = (blocks: Block[]) => blocks.map((b) => ("heading" in b ? b.heading : "para" in b ? b.para : "item" in b ? b.item : `${b.field}: ${b.answer ?? "____"}`)).join("\n");
const file = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");

describe("a fair paper", () => {
  it("every kind is made when the facts are there, and none is signed", () => {
    for (const name of KINDS) {
      const a = paper(name);
      expect(a.left_open).toContain("signatures and dates");
      const text = said(a.paper);
      expect(text).toContain("For the employer (Thandi Mokoena, director): ____");
      expect(text).toContain("Date: ____");
      expect(file(labourPdf(a)).startsWith("%PDF-1.4")).toBe(true);
    }
  });

  it("nothing at all: it asks, and never makes half a paper", () => {
    for (const kind of KINDS) {
      const a = workOutPaper(readPaper({ kind }), rules, TODAY);
      expect(a.result).toBe("ask");
      if (a.result === "ask") expect(a.ask.length).toBeGreaterThan(5);
    }
  });

  it("each single fact of a contract that the Act asks for is asked for when it is missing", () => {
    for (const key of ["business_name", "business_address", "signer", "employee", "job", "duties", "place", "start_date", "hours_per_week", "days_per_week", "hours_text", "wage", "wage_per", "pay_day", "other_pay", "deductions", "council", "farm_or_domestic", "probation_months", "earlier_service"]) {
      expect(go("contract", { [key]: undefined }).result).toBe("ask");
    }
  });

  it("the Stick gets the file and what is left open, not the whole text back", () => {
    const reply = paperReply(paper("warning"), "Written warning.pdf");
    expect(reply).toMatchObject({ result: "paper", file: "Written warning.pdf" });
    expect("paper" in reply).toBe(false);
    expect(reply.next).toContain("not signed");
  });
});

describe("a contract", () => {
  it("states leave and notice for the days worked, and longer notice for farm and domestic work", () => {
    const text = said(paper("contract").paper);
    expect(text).toContain("15 working days (3 weeks)");
    expect(text).toContain("30 working days in every 36 months");
    expect(text).toContain("one week in the first six months, two weeks from six months to a year, and four weeks from a year on");
    expect(said(paper("contract", { farm_or_domestic: true }).paper)).toContain("four weeks from six months to a year");
    const twoDays = said(paper("contract", { hours_per_week: 16, days_per_week: 2, wage: 500, wage_per: "week" }).paper);
    expect(twoDays).toContain("6 working days (3 weeks)");
    expect(twoDays).not.toContain("Family responsibility");
  });

  it("exactly the minimum wage is fine, by the hour, the week and the month; a cent less an hour is not", () => {
    for (const [wage, wage_per] of [[30.23, "hour"], [1360.35, "week"], [5894.85, "month"]] as const) expect(paper("contract", { wage, wage_per }).result).toBe("paper");
    for (const [wage, wage_per] of [[30.22, "hour"], [1359.9, "week"], [5894.4, "month"]] as const) expect(refusal("contract", { wage, wage_per })).toContain("R30.23");
  });

  it("pay in kind never makes up the minimum", () => {
    expect(refusal("contract", { wage: 4500, other_pay: "Food and a room worth R2,000 a month" })).toContain("also when they agree to less");
  });

  it("says that a newer minimum wage isn't known, from the next first of March", () => {
    expect(paper("contract", { start_date: "2027-02-28" }).notes.join(" ")).not.toContain("look it up");
    expect(paper("contract", { start_date: "2027-03-01" }).notes.join(" ")).toContain("look it up");
  });

  it("refuses too many ordinary hours in a week or a day", () => {
    expect(refusal("contract", { hours_per_week: 46, wage: 9000 })).toContain("45");
    expect(refusal("contract", { hours_per_week: 45, days_per_week: 4, wage: 9000 })).toContain("9 hours a day");
    expect(refusal("contract", { hours_per_week: 45, days_per_week: 4, wage: 9000 })).toContain("4-day week");
    expect(go("contract", { hours_per_week: 45, days_per_week: 6, wage: 9000 }).result).toBe("paper");
  });

  it("a trade's own rules have to be looked at first", () => {
    expect(asked("contract", { council: undefined })).toContain("bargaining council");
    expect(asked("contract", { council_checked: undefined })).toContain("Sectoral Determination 14");
    expect(paper("contract", { council: "none", council_checked: undefined }).result).toBe("paper");
  });

  it("a fixed term: no trial, a reason from three months on, and the small business exception", () => {
    const fixed = { probation_months: undefined, end_date: "2027-10-01" };
    expect(refusal("contract", { ...fixed, end_reason: "trial" })).toContain("try somebody out");
    expect(asked("contract", fixed)).toContain("How many people");
    expect(asked("contract", { ...fixed, staff: 30 })).toContain("Why does the work itself end");
    expect(said(paper("contract", { ...fixed, staff: 30, end_reason: "stand_in", end_reason_text: "Nomsa is away until then" }).paper)).toContain("stands in for somebody who is away for a time. Nomsa is away until then.");
    expect(paper("contract", { ...fixed, staff: 9 }).result).toBe("paper");
    expect(paper("contract", { ...fixed, end_date: "2027-04-04", staff: undefined }).result).toBe("paper");
    expect(asked("contract", { ...fixed, end_date: "2026-12-31" })).toContain("before the start");
    expect(asked("contract", { ...fixed, end_date: "2028-06-01", staff: 30, end_reason: "busy_period", end_reason_text: "Big order" })).toContain("12 months");
    expect(paper("contract", { ...fixed, end_date: "2029-06-01", staff: 30, end_reason: "project", end_reason_text: "The dam" }).notes.join(" ")).toContain("week's pay for each full year");
    expect(paper("contract", { ...fixed, staff: 30, end_reason: "other", end_reason_text: "It suits us" }).notes.join(" ")).toContain("checked first");
  });
});

describe("what isn't fair is refused, whatever else is missing", () => {
  it("a dismissal without a hearing", () => {
    expect(refusal("decision", { heard: "no" })).toContain("no hearing");
    const bare = workOutPaper(readPaper({ kind: "decision", outcome: "dismissal_without_notice", heard: "no" }), rules, TODAY);
    expect(bare.result).toBe("refused");
  });
  it("a decision on a hearing that hasn't been held, or a last day before it", () => {
    expect(refusal("decision", { hearing_date: "2026-12-30" })).toContain("hasn't happened yet");
    expect(refusal("decision", { last_day: "2026-12-20" })).toContain("before the hearing");
  });
  it("a hearing that is already decided, or too soon", () => {
    expect(refusal("hearing_notice", { decided_already: true })).toContain("isn't a hearing");
    for (const hearing_date of ["2026-12-24", "2026-12-25", "2026-12-26"]) expect(refusal("hearing_notice", { hearing_date })).toContain("48 hours");
    expect(paper("hearing_notice", { hearing_date: "2026-12-27" }).notes.join(" ")).toContain("only works when the employee gets the paper today");
    expect(refusal("hearing_notice", { hearing_date: "2026-12-26" })).toContain("48 hours");
    const road = go("hearing_notice", { hearing_date: "2026-12-26" });
    if (road.result === "refused") expect(road.honest_road).toContain("28 December 2026");
    const sunday = go("hearing_notice", { hearing_date: "2027-03-26" }, "2027-03-25");
    if (sunday.result === "refused") expect(sunday.honest_road).toContain("30 March 2027"); // Good Friday, the weekend and Family Day are skipped
    expect(sunday.result).toBe("refused");
  });
  it("the wage it names is never one that is too low itself", () => {
    const a = go("contract", { wage: 4500 });
    if (a.result === "refused") {
      expect(a.why.join(" ")).toContain("R23.08");
      expect(a.honest_road).toContain("R5,894.85 a month");
    }
    expect(a.result).toBe("refused");
    expect(paper("contract", { wage: 5894.85 }).result).toBe("paper");
  });
  it("nobody named yet who leads it: the note still reads as a sentence", () => {
    const a = workOutPaper(readPaper({ kind: "hearing_notice", led_by_involved: true }), rules, TODAY);
    expect(JSON.stringify(a)).not.toContain("undefined");
  });
  it("a warning before the employee has spoken", () => {
    expect(refusal("warning", { heard: "no" })).toContain("their side");
  });
  it("a retrenchment that is already decided", () => {
    expect(refusal("retrenchment_notice", { decided_already: true })).toContain("talks first");
  });
});

describe("what somebody else has to look at first", () => {
  it("every sensitive link stops every paper but a contract, until somebody who knows has looked", () => {
    for (const name of KINDS.filter((k) => k !== "contract")) {
      for (const link of LINKS) expect(go(name, { linked_to: [link] }).result).toBe("advice");
      expect(paper(name, { linked_to: ["union"], checked_by: "Ms Naidoo, labour lawyer" }).notes.join(" ")).toContain("Ms Naidoo");
      expect(asked(name, { linked_to: undefined })).toContain("Ask the owner, don't guess");
    }
  });
  it("a decision without a hearing stays refused, also when somebody looked at it", () => {
    expect(go("decision", { heard: "no", checked_by: "A lawyer" }).result).toBe("refused");
  });
  it("what the paper's own words speak of counts too, also when the list says none", () => {
    for (const their_answer of ["She is pregnant and feels sick in the mornings", "I was in hospital", "It is because I am the shop steward", "I went to the CCMA about my pay", "They all were on strike"]) {
      expect(go("warning", { their_answer }).result).toBe("advice");
      expect(go("decision", { their_answer }).result).toBe("advice");
      expect(go("warning", { their_answer, checked_by: "The CCMA help line" }).result).toBe("paper");
    }
    expect(go("warning", { what_happened: "A customer complained about rude words on 21 December 2026" }).result).toBe("paper");
  });
  it("more than fifty people in the business", () => {
    expect(go("retrenchment_notice", { staff: 51 }).result).toBe("advice");
    expect(go("retrenchment_notice", { staff: 50 }).result).toBe("paper");
  });
});

describe("the words on the papers", () => {
  it("a hearing notice tells the employee what they may do, and keeps the pay when they stay home", () => {
    const text = said(paper("hearing_notice").paper);
    for (const w of ["Nothing has been decided", "colleague or a shop steward", "witnesses", "language you are comfortable in", "full pay", "30 December 2026"]) expect(text).toContain(w);
    expect(said(paper("hearing_notice", { suspended: false }).paper)).not.toContain("full pay");
    expect(paper("hearing_notice", { led_by_involved: true }).notes.join(" ")).toContain("somebody else");
  });
  it("a dismissal names the CCMA and its thirty days; a warning doesn't dismiss", () => {
    const text = said(paper("decision").paper);
    expect(text).toContain("within 30 days");
    expect(text).toContain("www.ccma.org.za");
    const warned = said(paper("decision", { outcome: "final_warning", last_day: undefined, notice_text: undefined }).paper);
    expect(warned).toContain("12 months");
    expect(warned).not.toContain("employment ends");
    expect(paper("decision", { heard: "did_not_come", their_answer: undefined }).result).toBe("paper");
  });
  it("a warning counts from the day it is signed, for the usual time, and is never dated by us", () => {
    const a = paper("warning");
    expect(said(a.paper)).toContain("6 months from the day it is signed");
    expect(a.notes.join(" ")).toContain("Never give it an earlier date");
    expect(said(paper("warning", { level: "final" }).paper)).toContain("12 months from the day it is signed");
    expect(asked("warning", { valid_months: 24 })).toContain("Why 24");
  });
  it("review days come in order and lie ahead", () => {
    const text = said(paper("improvement_plan").paper);
    expect(text.indexOf("15 January 2027")).toBeLessThan(text.indexOf("5 February 2027"));
    expect(asked("improvement_plan", { review_dates: ["2026-12-01"] })).toContain("passed already");
    expect(asked("improvement_plan", { review_dates: ["2027-02-30"] })).toContain("as a day");
  });
  it("a retrenchment letter says that it is open and names every point", () => {
    const text = said(paper("retrenchment_notice").paper);
    expect(text).toContain("Nothing has been decided");
    for (let i = 1; i <= 9; i++) expect(text).toContain(`\n${i}. `);
    expect(said(paper("retrenchment_notice", { union: "SACCAWU" }).paper)).toContain("To: SACCAWU");
    expect(asked("retrenchment_notice", { employee: undefined })).toContain("gets their own");
  });
  it("a name that can't be printed stays open for a pen, and other words lose only the mark", () => {
    const a = paper("warning", { employee: "Tshilidzi Ṱhavhani", their_answer: "Ṱhavhani was ill 🙂" });
    expect(a.left_open).toContain("the employee's name");
    expect(said(a.paper)).toContain("Thavhani was ill.");
    expect(file(labourPdf(a))).not.toContain("Tshilidzi");
  });
  it("long answers go on to a next page", () => {
    expect(file(labourPdf(paper("warning", { what_happened: "He came late again. ".repeat(60), their_answer: "The taxi broke down. ".repeat(60), rule: "Be on time. ".repeat(90) })))).toMatch(/\/Count [23]/);
  });
});

describe("what a Stick may send", () => {
  it("wrong shapes get a plain message, never a paper", () => {
    for (const bad of [null, [], { kind: "firing" }, { ...PAPERS.warning, heard: "maybe" }, { ...PAPERS.warning, linked_to: ["money"] }, { ...PAPERS.warning, linked_to: "union" }, { ...PAPERS.contract, wage: "a lot" }, { ...PAPERS.contract, wage: -1 }, { ...PAPERS.hearing_notice, decided_already: "no" }]) {
      expect(() => readPaper(bad)).toThrow(LabourError);
    }
    expect(() => go("contract", { hours_per_week: 0 })).toThrow(LabourError);
    expect(() => go("contract", { days_per_week: 8 })).toThrow(LabourError);
  });
  it("a date that doesn't exist is asked again", () => {
    expect(asked("contract", { start_date: "4 January" })).toContain("as a day");
    expect(asked("hearing_notice", { hearing_date: "2027-02-30" })).toContain("as a day");
  });
  it("the file's name can't leave the Stick's folder", () => {
    expect(labourFileName("Written warning", "../../etc/passwd", TODAY)).toBe("Written warning etc passwd 2026-12-25 not signed.pdf");
    expect(labourFileName("Notice of possible retrenchment", undefined, TODAY)).toBe("Notice of possible retrenchment 2026-12-25 not signed.pdf");
  });
});

describe("the tool, the skill and the rules say the same", () => {
  it("the engine's tool list carries this very tool", () => {
    const def = sticksTools.find((t) => t.name === "labour_paper")!;
    expect({ name: def.name, description: def.description, inputSchema: def.inputSchema }).toEqual(LABOUR_TOOL);
  });
  it("the skill's text names every kind and every answer", () => {
    for (const word of ["labour_paper", "`ask`", "`refused`", "`advice`", "`paper`", ...KINDS.filter((k) => k !== "warning").map((k) => `kind ${k}`)]) expect(active.body).toContain(word);
  });
  it("the skill's figures are the rules file's", () => {
    const latest = rules.minimum_wage.at(-1)!;
    expect(active.body).toContain(`R${latest.hour} an hour since 1 March ${latest.from.slice(0, 4)}`);
    expect(active.body).toContain(`from March ${latest.before.slice(0, 4)}, look up`);
    expect(active.body).toContain(`At least ${rules.hearing_notice_days * 24} hours`);
    expect(active.body).toContain(`within ${rules.ccma.days} days`);
  });
  it("every reason for a fixed term is in the rules, but for a trial and another reason", () => {
    expect([...Object.keys(rules.fixed_term.reasons), "trial", "other"].sort()).toEqual([...END_REASONS].sort());
  });
});
