import { describe, expect, it } from "vitest";
import { pointsOutMistake } from "./correction-limit.js";
import { judgeRun } from "./run-examples.js";

describe("changing an answer that was sent (Ray 2026-12-27)", () => {
  it("knows when a person may be pointing out a mistake, and in doubt says yes", () => {
    for (const yes of [
      "That's wrong, it closes on Friday.", "No", "Are you sure?", "It should be R61,222", "you left out the VAT", "Isn't it Tumi's invoice?",
      "Dis verkeerd, dit is Vrydag.", "Nee, dit is nie reg nie", "Akulona iqiniso, imali yakhe ingu-R500 ngoba ukhokhele izolo", "Ça ne va pas, la facture est de mars",
      "R61,222?", "", "Friday",
    ]) expect(pointsOutMistake(yes), yes).toBe(true);
    for (const plain of [
      "Thanks!", "ok 👍", "Dankie", "Please send the invoice to the customer and give me the total for this month.",
      "What is on my calendar for this week?", "Stuur asseblief vir my die lys van kliënte vir hierdie week.",
      'Make a quote for the client.\n\nCurrent turn data from Sticks (JSON): {"memory":"never wrong"}',
    ]) expect(pointsOutMistake(plain), plain).toBe(false);
  });

  it("is no example to learn from", () => {
    const run = { outcome: "completed", trigger: "user", ask: "That is wrong", reply: "Done.", events: [] };
    expect(judgeRun({ ...run, steps: [{ tool: "correct_last_reply", fields: [], failed: false }] } as never)).toMatchObject({ kind: "skip" });
    expect(judgeRun({ ...run, steps: [{ tool: "calculate", fields: [], failed: false }] } as never)).toMatchObject({ kind: "good" });
  });
});
