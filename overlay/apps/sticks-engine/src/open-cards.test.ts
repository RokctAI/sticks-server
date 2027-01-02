import { describe, expect, it } from "vitest";
import { plainYes, sameRequest, sameTeammate } from "./open-cards.js";

// Which waiting card a new one is the same as (Ray 2027-01-02: "This is the fifth time he has sent it").
describe("the same question", () => {
  it("is the same step with the same values, in any order", () => {
    expect(sameRequest({ a: 1, b: { c: [1, 2], d: undefined } }, { b: { c: [1, 2] }, a: 1 })).toBe(true);
    expect(sameRequest({ to: "a@b.co", body: "Hi" }, { to: "a@b.co", body: "Hello" })).toBe(false);
  });

  it("is answered in the chat by a yes and nothing else", () => {
    for (const yes of ["Yes", "yes please!", "Ja", "Yep, do it", "go ahead", "Ok yes", "Approve", "yes change her"]) expect(plainYes(yes), yes).toBe(true);
    for (const no of ["ok", "thanks", "yes but not the refunds", "no", "yes?? what is role", "is it done", "don't do it", "yes and also HR", ""]) expect(plainYes(no), no).toBe(false);
  });

  it("is about the same teammate only for the steps that are about one", () => {
    expect(sameTeammate("set_child_instructions", { botId: "t", instructions: "A" }, { botId: "t", instructions: "B" })).toBe(true);
    expect(sameTeammate("set_child_instructions", { botId: "t" }, { botId: "u" })).toBe(false);
    expect(sameTeammate("list_fleet", {}, {})).toBe(false);
    expect(sameTeammate("email_send", { botId: "t" }, { botId: "t" })).toBe(false);
  });
});
