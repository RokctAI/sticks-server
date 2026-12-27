import { describe, expect, it } from "vitest";
import { BUILTIN_TOOL_NAMES } from "../../../packages/contracts/src/bots/builtin-tools.ts";
import { NUMBER_GUARD_MARKER } from "./number-guard.js";
import { DRAFT_NOTE_START, ONCE_MORE_NOTE, PlainAnswer, plainDates, shopTalk } from "./plain-answer.js";
import { ALL_STICK_TOOL_NAMES } from "./stick-tools.js";

const TOOLS = new Set<string>([...ALL_STICK_TOOL_NAMES, ...BUILTIN_TOOL_NAMES]);

describe("one finished answer in plain words (Ray 2026-12-26)", () => {
  it("writes dates as people do, and leaves copied text alone", () => {
    expect(plainDates("It closes on 2026-12-31, not 2027-01-08.")).toBe("It closes on 31 December 2026, not 8 January 2027.");
    expect(plainDates("**Closing date:** 2026-12-31 (5 days)")).toBe("**Closing date:** 31 December 2026 (5 days)");
    for (const same of [
      "See `2026-12-31`",
      "```\n2026-12-31\n```",
      "[the page](https://example.org/2026-12-31)",
      "https://example.org/a?d=2026-12-31",
      "report-2026-12-31.pdf",
      "2026-12-31.pdf",
      "2026-12-31T10:00:00Z",
      "INV-2026-12-31",
      "2026-02-31",
      "Dit sluit op 2026-12-31.\n```en af\nIt closes on 2026-12-31.\n```",
    ])
      expect(plainDates(same)).toBe(same);
  });

  it("finds tool names, typed sums and talk about its own rules, as in the chat Ray showed", () => {
    expect(shopTalk("I couldn't make the task plan, because the tenders_plan tool isn't available to me.", "accept", TOOLS)).toEqual(["tenders_plan"]);
    expect(shopTalk('That is 5 days away (days_between("2026-12-26", "2026-12-31")).', "when?", TOOLS)).toEqual(["days_between"]);
    expect(shopTalk("My rules say I must work this out with the calculate tool.", "when?", TOOLS)).toEqual(["My rules", "calculate tool"]);
  });

  it("lets an answer be: ordinary words, code, and what the person asked about", () => {
    expect(shopTalk("The house rules of the venue say no food. Your invoice_number is on the form.", "food?", TOOLS)).toEqual([]);
    expect(shopTalk("```\nweb_search()\n```", "show me the code", TOOLS)).toEqual([]);
    expect(shopTalk("My instructions are to look after your diary.", "What are your instructions?", TOOLS)).toEqual([]);
    expect(shopTalk("web_search looks things up on the web.", "what does web_search do?", TOOLS)).toEqual([]);
    // The Stick's memory under the message is not the person's word.
    expect(shopTalk("My rules say no.", 'When?\n\nCurrent turn data from Sticks (JSON):\n{"durableMemory":"rules"}', TOOLS)).toEqual(["My rules"]);
    // Nor is a job that the engine wrote.
    expect(shopTalk("I called tenders_plan.", `Call tenders_plan once. ${"x".repeat(1600)}`, TOOLS)).toEqual(["tenders_plan"]);
  });

  it("sends a draft back once, before the person has it, and never the check's own follow-up", () => {
    const p = new PlainAnswer(TOOLS);
    const draft = { runId: "r1", draft: "The total is R57,310.", asked: "what is the total?", told: ["R1,000 and 3 boxes"] };
    const note = p.check(draft)!;
    expect(note.startsWith(DRAFT_NOTE_START)).toBe(true);
    expect(note).toContain("57310");
    expect(p.check(draft)).toBeUndefined();
    expect(p.check({ ...draft, runId: "r2", told: ['{"result":"57310"}'] })).toBeUndefined();
    expect(p.check({ ...draft, runId: "r3", asked: `${NUMBER_GUARD_MARKER} Your last reply has figures` })).toBeUndefined();
    expect(p.check({ ...draft, runId: "r4", pictures: true })).toBeUndefined();
  });

  it("the look after the run never brings the whole reply a second time (Ray 2026-12-27, his morning brief)", () => {
    const p = new PlainAnswer(TOOLS);
    const asked = `${NUMBER_GUARD_MARKER} Your last reply has figures that did not come from the calculate tool: 365.`;
    const brief = `Corrected: here is the morning brief again.\n\n${"- **Calendar:** I can't see it. Connect a calendar plugin.\n".repeat(8)}`;
    expect(p.check({ runId: "r1", draft: brief, asked, told: [] })).toBe(ONCE_MORE_NOTE);
    expect(p.check({ runId: "r1", draft: "NO_RESPONSE", asked: ONCE_MORE_NOTE, told: [] })).toBeUndefined();
    // It isn't counted as an answer that was put right, and a short correction goes out at once.
    expect(p.finished({ runId: "r1" })).toBeUndefined();
    expect(p.check({ runId: "r2", draft: "The total I gave was wrong: it is R61,222, not R57,310.", asked, told: [] })).toBeUndefined();
  });

  it("the look after the run asks only what the Stick wasn't asked yet, and all of it when the draft went out after all", () => {
    const p = new PlainAnswer(TOOLS);
    p.check({ runId: "r1", draft: "The total is R57,310.", asked: "", told: [] });
    expect(p.after("r1", "It is about R57,310, or R61,222.", ["57310", "61222"])).toEqual(["61222"]);
    expect(p.after("r1", "The total is R57,310.", ["57310"])).toEqual(["57310"]);
    p.finished({ runId: "r1" });
    expect(p.after("r1", "It is about R57,310.", ["57310"])).toEqual(["57310"]);
  });

  it("tells how the second try came out, by the kind of fault", () => {
    const at = new Date("2026-12-26T12:00:00Z");
    const p = new PlainAnswer(TOOLS, () => at);
    const first = { runId: "r1", draft: "The total is R57,310, from tenders_plan. My rules say so.", asked: "what is it?", told: ["R1,000"] };
    const note = p.check(first)!;
    // The note names 57310 itself, and is the newest message now: neither makes the figure right.
    expect(p.check({ ...first, draft: "It is R57,310.", asked: note, told: ["R1,000", note] })).toBeUndefined();
    expect(p.finished({ runId: "r1" })).toEqual({ at, kinds: ["figure", "tool", "setup"], right: false, first: first.draft, second: "It is R57,310." });
    expect(p.finished({ runId: "r1" })).toBeUndefined();
    p.check({ ...first, runId: "r2" });
    p.check({ ...first, runId: "r2", draft: "It is R57,310.", asked: note, told: ["R1,000", note, '{"result":"57310"}'] });
    expect(p.finished({ runId: "r2" })).toMatchObject({ right: true });
    // The second try never came, so the first one went out.
    p.check({ ...first, runId: "r3" });
    expect(p.finished({ runId: "r3" })).toMatchObject({ right: false, second: "" });
  });
});
