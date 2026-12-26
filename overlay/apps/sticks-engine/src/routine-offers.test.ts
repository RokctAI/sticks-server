import { describe, expect, it } from "vitest";
import { defaultCompanyHours, type Hours } from "./duty.js";
import { ROLE_END, ROLE_START } from "./role-training.js";
import { type Candidate, cronOf, fitHours, offerPath, offerPrompt, parseJobs, parseWhen, roleOf, routinePrompt, sticksFor } from "./routine-offers.js";

const TZ = "Africa/Johannesburg";
const week = defaultCompanyHours(TZ);
const stick = (id: string, description: string, more: Partial<Candidate> = {}): Candidate => ({
  id, spaceId: "s1", userId: "u1", spawnKey: null, description, instructions: null, assigned: false, ...more,
});

describe("regular work a Stick offers when an app is connected (queue item 298)", () => {
  it("asks the Sticks whose role suits the app, and the chief of staff only when none does", () => {
    const chief = stick("chief", "Chief of staff");
    const care = stick("care", "Customer care\nAnswers clients");
    const books = stick("books", "Bookkeeper");
    const maker = stick("maker", "Warehouse packer");
    const team = [chief, care, books, maker];
    expect(sticksFor("gmail", "chief", team, "u1").map((s) => s.id)).toEqual(["care", "books"]);
    expect(sticksFor("xero", "chief", team, "u1").map((s) => s.id)).toEqual(["books"]);
    expect(sticksFor("whatsapp", "chief", team, "u1").map((s) => s.id)).toEqual(["care"]);
    expect(sticksFor("slack", "chief", team, "u1").map((s) => s.id)).toEqual(["chief"]);
    expect(sticksFor("an-app-nobody-listed", "chief", team, "u1").map((s) => s.id)).toEqual(["chief"]);
  });

  it("asks at most three, never the platform's own Sticks or one assigned to a person, but does ask the owner's PA", () => {
    const chief = stick("chief", "Chief of staff");
    const many = ["a", "b", "c", "d"].map((id) => stick(id, "Sales"));
    expect(sticksFor("gmail", "chief", [chief, ...many], "u1").map((s) => s.id)).toEqual(["a", "b", "c"]);
    const own = [
      stick("watch", "Marketing", { spawnKey: "sticks-market-watch:s1" }),
      stick("junior", "Sales", { assigned: true }),
      stick("pa", "PA", { spawnKey: "sticks-owner-pa:s1" }),
    ];
    expect(sticksFor("gmail", "chief", [chief, ...own], "u1").map((s) => s.id)).toEqual(["pa"]);
    // Another owner's app is not for this owner's PA.
    expect(sticksFor("gmail", "chief", [chief, ...own], "u2").map((s) => s.id)).toEqual(["chief"]);
  });

  it("waits while the lead is still the onboarding Stick", () => {
    expect(sticksFor("gmail", "o", [stick("o", "Onboarding", { spawnKey: "sticks-onboarding:acme" })], "u1")).toEqual([]);
  });

  it("reads the role from the description's first line and the training block, not from the purpose under it", () => {
    expect(roleOf("Warehouse packer\nHelps sales with parcels", null)).toBe("Warehouse packer");
    expect(roleOf("Thandi", `Hi.\n${ROLE_START}\nYour roles: Accounts User, Sales User.\nMore.\n${ROLE_END}`)).toBe("Thandi Accounts User, Sales User");
  });

  it("reads the times a Stick writes", () => {
    expect(parseWhen("weekdays 09:00")).toEqual({ days: ["mon", "tue", "wed", "thu", "fri"], time: "09:00" });
    expect(parseWhen("every weekday at 9:00")?.time).toBe("09:00");
    expect(parseWhen("daily 08:30")?.days).toHaveLength(7);
    expect(parseWhen("Thursday and Monday 14:00")).toEqual({ days: ["mon", "thu"], time: "14:00" });
    expect(parseWhen("mon,thu 14:00")).toEqual({ days: ["mon", "thu"], time: "14:00" });
    expect(parseWhen("when it is quiet")).toBeUndefined();
    expect(parseWhen("month end 09:00")).toBeUndefined();
    expect(parseWhen("mon 25:00")).toBeUndefined();
  });

  it("keeps a job inside working hours", () => {
    const early = { days: ["mon", "tue"] as const, time: "06:00" };
    expect(fitHours({ days: [...early.days], time: early.time }, week)).toEqual({ days: ["mon", "tue"], time: "08:00" });
    expect(fitHours({ days: ["fri", "sat"], time: "10:00" }, week)).toEqual({ days: ["fri"], time: "10:00" });
    expect(fitHours({ days: ["sun"], time: "10:00" }, week)).toEqual({ days: ["mon"], time: "10:00" });
    expect(fitHours({ days: ["sun"], time: "05:00" }, null)).toEqual({ days: ["sun"], time: "05:00" });
    const uneven: Hours = { tz: TZ, days: { mon: [["08:00", "12:00"]], tue: [["13:00", "17:00"]] } };
    expect(fitHours({ days: ["mon", "tue"], time: "07:00" }, uneven)).toEqual({ days: ["tue"], time: "13:00" });
  });

  it("writes the schedule as cron", () => {
    expect(cronOf({ days: ["mon", "tue", "wed", "thu", "fri"], time: "09:00" })).toBe("0 9 * * 1-5");
    expect(cronOf({ days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], time: "08:30" })).toBe("30 8 * * *");
    expect(cronOf({ days: ["thu", "sun"], time: "14:05" })).toBe("5 14 * * 0,4");
  });

  it("takes at most two well-formed jobs from a note and leaves the rest", () => {
    const note = [
      "Here is my offer:",
      "- Client enquiries | weekdays 09:00 | I answer new client emails and draft replies for your yes.",
      "- client enquiries | daily 10:00 | The same job twice.",
      `- Too long to show | daily 10:00 | ${"x".repeat(301)}`,
      "2. Weekly recap | fri 18:00 | I list the clients still waiting for an answer.",
      "- A third | mon 09:00 | I do one more thing.",
    ].join("\n");
    expect(parseJobs(note, week)).toEqual([
      { name: "Client enquiries", days: ["mon", "tue", "wed", "thu", "fri"], time: "09:00", what: "I answer new client emails and draft replies for your yes." },
      { name: "Weekly recap", days: ["fri"], time: "08:00", what: "I list the clients still waiting for an answer." },
    ]);
    expect(parseJobs("", week)).toEqual([]);
  });

  it("the ask starts no work, and the routine carries the owner's words and what their yes does not cover", () => {
    const ask = offerPrompt("gmail", "Gmail", ["Morning brief"], { userId: "u1" });
    expect(ask).toContain(offerPath("gmail", "u1"));
    expect(ask).toMatch(/^Your owner has just connected Gmail/);
    // With more than one owner the Stick is told whose app it is, and each has a note of their own.
    expect(offerPrompt("gmail", "Gmail", [], { userId: "u2", called: "Ann" })).toMatch(/^Ann, one of the owners, has just connected Gmail/);
    expect(offerPath("gmail", "u2")).not.toBe(offerPath("gmail", "u1"));
    expect(ask).toContain("schedule nothing yourself");
    expect(ask).toContain("Morning brief");
    const run = routinePrompt({ name: "Client enquiries", days: ["mon"], time: "09:00", what: "I answer new client emails." }, "Gmail");
    expect(run).toContain("I answer new client emails.");
    expect(run).toContain("still ask before anything is sent, paid, signed or deleted");
    expect(ask + run).not.toMatch(/ROKCT|Rakazo|\bbot\b/i);
  });
});
