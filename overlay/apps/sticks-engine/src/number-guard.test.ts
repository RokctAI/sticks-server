import { describe, expect, it } from "vitest";
import { numberGuardPrompt, numbersIn, shouldGuard, uncalculatedNumbers } from "./number-guard.js";

describe("number guard", () => {
  it("lets through what the person wrote, the instructions, tool results, small counts, years and round hundreds", () => {
    expect(uncalculatedNumbers("Step 2 of 3: the R7,935 invoice, rebate R17,235, VAT R1,035.00, in 2026, about 500.", ["R7,935 incl VAT", "primary rebate R17,235", '{"result": "1035.00"}'])).toEqual([]);
  });

  it("flags figures worked out in the head, and treats a percentage as its fraction too", () => {
    expect(uncalculatedNumbers("The PO total was 8,000 and the gap is R1,500.", ["80 boxes at R100"])).toEqual(["1500", "8000"]);
    expect(numbersIn("7.5% off").has(0.075)).toBe(true);
    expect(uncalculatedNumbers("rate 0.075", ["7.5% discount"])).toEqual([]);
  });

  it("asks once: a reply to the check is not checked again", () => {
    const p = numberGuardPrompt({ inReply: ["1500"] });
    expect(p).toContain("1500");
    expect(shouldGuard(p)).toBe(false);
    expect(shouldGuard("How much VAT?")).toBe(true);
  });

  it("is one try only when the check comes as a follow-up run's prompt", () => {
    expect(shouldGuard(numberGuardPrompt({ inReply: ["42"] }), "Why does the app crash?")).toBe(false);
  });

  it("asks for an in-place fix with correct_last_reply, not a second message", () => {
    expect(numberGuardPrompt({ inReply: ["42"] })).toContain("correct_last_reply");
  });

  it("ends without a message once the reply is right, and never asks to show the sum (Ray 2026-12-26)", () => {
    for (const p of [numberGuardPrompt({ inReply: ["42"] }), numberGuardPrompt({ inReply: [], onTheWay: ["42"] })]) {
      expect(p).toContain("answer with only NO_RESPONSE");
      expect(p).not.toContain("show the expression");
    }
  });

  it("leaves a time of day alone, and nothing that only looks like one (Ray 2026-12-26)", () => {
    expect(uncalculatedNumbers("As of 15:53, or 14h45, or 9:42 PM; the backup ran at 02:47:38.", [])).toEqual([]);
    expect(uncalculatedNumbers("Ratio 57:310 and R15:530.", [])).not.toEqual([]);
  });

  it("lets a sum through that is written out and right, from figures that were given", () => {
    const told = ["100 boxes, R11,500 incl VAT. The order says 80 boxes at R100 each excl VAT. VAT is 15%."];
    for (const right of [
      "The order comes to 80 × R100 = R8,000, and 15% of R8,000 = **R1,200**.",
      "80 boxes x R100 = R8,000, and R8,000 + 15% = R9,200. So R9,200 against R11,500.",
      "R11,500 ÷ 1.15 = R10,000 excl VAT, and R11,500 - R10,000 = R1,500.",
    ]) expect(uncalculatedNumbers(right, told)).toEqual([]);
    // A wrong answer, a figure that nobody gave, and an answer with no sum beside it.
    expect(uncalculatedNumbers("80 × R100 = R8,500.", told)).toEqual(["8500"]);
    expect(uncalculatedNumbers("80 × R135 = R10,800.", told)).toEqual(["135", "10800"]);
    expect(uncalculatedNumbers("The order comes to R8,000.", told)).toEqual(["8000"]);
    expect(uncalculatedNumbers("R11,500 / 1.25 = R9,200.", told)).toEqual(["1.25", "9200"]);
    expect(uncalculatedNumbers("80 × R100 = R8,000 and the VAT is R1,250.", told)).toEqual(["1250"]);
  });

  it("lets a number stand that is part of a name, never an amount behind a word with a capital (Ray 2026-12-27)", () => {
    for (const name of [
      "Connect a Google or Microsoft 365 calendar plugin under Plugins.",
      "Microsoft\u00a0365, Office 365 and Dynamics 365.",
      "They print on a LaserJet 4100 and fly on a Boeing 737.",
      "Section 129 of the National Credit Act, Act 34 of 2005, and form 14.01.",
      "It is ISO 9001 certified. The page gives HTTP 404, in version 2.15.3 and in v1.44.0.",
      "We meet in Room 214, at 340 Nelson Mandela Drive, off the Route 523.",
    ]) expect(uncalculatedNumbers(name, [])).toEqual([]);
    for (const [amount, bad] of [
      ["Total 365.", ["365"]],
      ["Revenue R4,120.", ["4120"]],
      ["Office 4120, Rent 9050.", ["4120", "9050"]],
      ["Microsoft R365 a month.", ["365"]],
      ["Section 129,500 and page 4 120.", ["4120", "129500"]],
      ["Room 950, breakfast 120.", ["120", "950"]],
      ["Sales 340, Main Road 350.", ["340", "350"]],
      ["Microsoft 365 costs 365.", ["365"]],
      ["Business 365 x 12 = 4380.", ["365", "4380"]],
      ["Sage 455 per month.", ["455"]],
    ] as const) expect(uncalculatedNumbers(amount, [])).toEqual(bad);
  });

  it("skips figures quoted as code, like an error message", () => {
    expect(uncalculatedNumbers("The error is `A RenderFlex overflowed by 42 pixels`.", [])).toEqual([]);
    expect(uncalculatedNumbers("Overflow of 42 pixels.", [])).toEqual(["42"]);
  });

  it("knows a figure that is written as a person writes it: without the sign, rounded, or as a percentage (queue item 982)", () => {
    expect(uncalculatedNumbers("You are R90,000 short.", ['{"result":"-90000"}'])).toEqual([]);
    expect(uncalculatedNumbers("Margin 23.7%, so R18,437 of it, R18,437.2 to be closer.", ['{"result":"23.684"}', '{"result":"18437.22"}'])).toEqual([]);
    expect(uncalculatedNumbers("The margin is 23.7%, about 24%.", ['{"result":"0.2368421053"}'])).toEqual([]);
    expect(uncalculatedNumbers("Costs are 56.84% of sales.", ['{"expression":"5684/10000*100","result":"56.84"}'])).toEqual([]);
    expect(uncalculatedNumbers("Owed: 18437.22", ['{"text":"Total\\n18437.22"}'])).toEqual([]);
  });

  it("still catches a figure that is rounded wrong, too exact, or that nobody gave", () => {
    expect(uncalculatedNumbers("Margin 23.6%, R18,438, R18,437.20 and R1,035.00.", ['{"result":"23.684"}', '{"result":"18437.22"}', '{"result":"1035.4"}'])).toEqual(["23.6", "1035", "18437.2", "18438"]);
    expect(uncalculatedNumbers("The total is R57,310.", ['{"result":"18437.22"}'])).toEqual(["57310"]);
    // A day or a count in the chat doesn't make a percentage.
    expect(uncalculatedNumbers("That is 12% more.", ["the 12th, 12 boxes"])).toEqual(["12"]);
    expect(uncalculatedNumbers("That is 12% more, 100% paid.", ['{"result":"0.1204"}'])).toEqual([]);
  });

  it("takes from a helper only the figures the helper had from somewhere (queue item 810)", () => {
    const passedOn = [{ text: "Sales were R41,250.50 and the total comes to R18437.22. Error `code 4711`.", sources: ['{"sales": 41250.5}'] }];
    expect(uncalculatedNumbers("Sales R41,250.50, total R18,437.22, code 4711.", [], passedOn)).toEqual(["18437.22"]);
    // The Stick worked the same figure out itself, or its owner wrote it.
    expect(uncalculatedNumbers("The total is R18,437.22.", ['{"result":"18437.22"}'], passedOn)).toEqual([]);
    expect(numberGuardPrompt({ inReply: ["18437.22"], passedOn: ["18437.22"] })).toContain("Your subagent or another Stick gave 18437.22 without a tool result");
    expect(numberGuardPrompt({ inReply: ["42"] })).not.toContain("subagent");
  });

  it("goes back as far as a figure was passed on (queue item 1037)", () => {
    const ledger = { text: "Sales were R41,250.50, the total is R18,437.22 and the margin 23.7%.", sources: ['{"sales": 41250.5}'], passedOn: [{ text: "The margin is 23.7%.", sources: ['{"result":"0.2368421053"}'] }] };
    expect(uncalculatedNumbers("Sales R41,250.50, total R18,437.22, margin 23.7%.", [], [ledger])).toEqual(["18437.22"]);
    expect(uncalculatedNumbers("The margin is 23.7%.", [], [{ ...ledger, passedOn: [{ text: "The margin is 23.7%.", sources: [] }] }])).toEqual(["23.7"]);
  });

  it("asks for the right figure in the last reply when a message on the way to it had a wrong one (queue item 1037)", () => {
    const p = numberGuardPrompt({ inReply: [], onTheWay: ["57310"] });
    expect(p).toContain("What you told the person while you were working has figures that did not come from the calculate tool, the person, or your instructions: 57310.");
    expect(p).toContain("The earlier message can't be changed");
    expect(p).not.toContain("Your last reply has figures");
    expect(shouldGuard(p)).toBe(false);
    const both = numberGuardPrompt({ inReply: ["42"], onTheWay: ["57310"] });
    expect(both).toContain("Your last reply has figures that did not come from the calculate tool, the person, or your instructions: 42.");
    expect(both).toContain("57310");
    expect(numberGuardPrompt({ inReply: ["42"] })).not.toContain("earlier message");
  });
});
