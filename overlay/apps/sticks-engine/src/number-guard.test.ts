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
    const p = numberGuardPrompt(["1500"]);
    expect(p).toContain("1500");
    expect(shouldGuard(p)).toBe(false);
    expect(shouldGuard("How much VAT?")).toBe(true);
  });

  it("is one try only when the check comes as a follow-up run's prompt", () => {
    expect(shouldGuard(numberGuardPrompt(["42"]), "Why does the app crash?")).toBe(false);
  });

  it("asks for an in-place fix with correct_last_reply, not a second message", () => {
    expect(numberGuardPrompt(["42"])).toContain("correct_last_reply");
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
    expect(numberGuardPrompt(["18437.22"], ["18437.22"])).toContain("Your subagent gave 18437.22 without a tool result");
    expect(numberGuardPrompt(["42"])).not.toContain("subagent");
  });
});
