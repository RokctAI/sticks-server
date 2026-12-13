import { describe, expect, it } from "vitest";
import { numberGuardPrompt, numbersIn, shouldGuard, uncalculatedNumbers } from "./number-guard.js";

describe("number guard", () => {
  it("lets through what the person wrote, the instructions, tool results, small counts, years and round hundreds", () => {
    expect(uncalculatedNumbers("Step 2 of 3: the R7,935 invoice, rebate R17,235, VAT R1,035.00, in 2026, about 500.", ["R7,935 incl VAT", "primary rebate R17,235", '{"result": "1035.00"}'])).toEqual([]);
  });

  it("flags figures worked out in the head, and treats a percentage as its fraction too", () => {
    expect(uncalculatedNumbers("The PO total was 8,000 and the gap is R1,500.", ["80 boxes at R100"])).toEqual(["1500", "8000"]);
    expect(numbersIn("7.5% off").has("0.075")).toBe(true);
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
});
