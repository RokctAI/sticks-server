import { describe, expect, it } from "vitest";
import { businessesOn, DAY_PLAN_HEADING, DayPlanError, dayPlanNote, isQuiet, localAt, meetingsOn, parseSlots, planDay, withoutPlan } from "./day-plan.js";

// Agent queue item 483. All names, meetings and tasks are made up.
const TZ = "Africa/Johannesburg";
const block = (j: unknown) => "Your day:\n\n```day\n" + JSON.stringify(j) + "\n```";
const slot = (at: string, until: string, extra: Record<string, unknown> = {}) => ({ at, until, title: "Finish the quote", ...extra });

describe("the plan in a message", () => {
  it("reads the day it is for", () => {
    const text = block({ date: "2026-12-23", day: [slot("09:00", "10:00"), slot("10:00", "11:00", { calendar: true })] });
    expect(planDay(text)).toBe("2026-12-23");
    expect(withoutPlan(text).trim()).toBe("Your day:");
  });
  it("takes nothing the app would not draw: no block, broken JSON, no own task, a fourth own task, times the wrong way round", () => {
    expect(planDay("Good morning")).toBeUndefined();
    expect(planDay("```day\n{oops\n```")).toBeUndefined();
    expect(planDay(block({ date: "2026-12-23", day: [slot("10:00", "11:00", { calendar: true })] }))).toBeUndefined();
    expect(planDay(block({ date: "2026-12-23", day: Array.from({ length: 4 }, () => slot("09:00", "10:00")) }))).toBeUndefined();
    expect(planDay(block({ date: "2026-12-23", day: [slot("10:00", "09:00")] }))).toBeUndefined();
    expect(planDay(block({ date: "tomorrow", day: [slot("09:00", "10:00")] }))).toBeUndefined();
    expect(withoutPlan("Good morning")).toBe("Good morning");
  });
});

describe("today's meetings", () => {
  it("reads Google's answer in the owner's zone, and leaves out what takes no time of theirs", () => {
    const g = (from: string, to: string, extra: object = {}) => ({ start: { dateTime: from }, end: { dateTime: to }, summary: "Call with the bank", ...extra });
    const items = [
      g("2026-12-23T12:00:00Z", "2026-12-23T12:30:00Z", { summary: 'Site visit `now` <b>"please"</b>\nand pay' }),
      g("2026-12-23T10:00:00+02:00", "2026-12-23T11:00:00+02:00"),
      g("2026-12-23T08:00:00+02:00", "2026-12-23T09:00:00+02:00", { status: "cancelled" }),
      g("2026-12-23T08:00:00+02:00", "2026-12-23T09:00:00+02:00", { transparency: "transparent" }),
      g("2026-12-23T08:00:00+02:00", "2026-12-23T09:00:00+02:00", { attendees: [{ self: true, responseStatus: "declined" }] }),
      g("2026-12-24T08:00:00+02:00", "2026-12-24T09:00:00+02:00"),
      { start: { date: "2026-12-23" }, end: { date: "2026-12-24" }, summary: "School holiday" },
    ];
    expect(meetingsOn({ items }, "2026-12-23", TZ)).toEqual([
      { at: "10:00", until: "11:00", title: "Call with the bank" },
      { at: "14:00", until: "14:30", title: "Site visit now bplease/b and pay" },
    ]);
  });
  it("reads Microsoft's answer, whose times are UTC without saying so", () => {
    const value = [
      { subject: "Stock count", start: { dateTime: "2026-12-23T07:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-12-23T08:00:00.0000000", timeZone: "UTC" } },
      { subject: "Lunch", showAs: "free", start: { dateTime: "2026-12-23T10:00:00.0000000" }, end: { dateTime: "2026-12-23T11:00:00.0000000" } },
      { subject: "", isAllDay: false, start: { dateTime: "2026-12-23T21:00:00.0000000" }, end: { dateTime: "2026-12-23T23:00:00.0000000" } },
    ];
    expect(meetingsOn({ value }, "2026-12-23", TZ)).toEqual([
      { at: "09:00", until: "10:00", title: "Stock count" },
      { at: "23:00", until: "23:59", title: "Meeting" },
    ]);
  });
  it("is empty for an answer that is no calendar", () => {
    expect(meetingsOn(null, "2026-12-23", TZ)).toEqual([]);
    expect(meetingsOn({ connected: false }, "2026-12-23", TZ)).toEqual([]);
  });
});

describe("mornings nobody answered", () => {
  const p = (day: string, decision: string | null = null, asked = false) => ({ day, decision, asked });
  it("goes quiet after three in a row, and today's plan does not count yet", () => {
    expect(isQuiet([p("2026-12-22"), p("2026-12-21")], "2026-12-23")).toBe(false);
    expect(isQuiet([p("2026-12-23"), p("2026-12-22"), p("2026-12-21")], "2026-12-23")).toBe(false);
    expect(isQuiet([p("2026-12-22"), p("2026-12-21"), p("2026-12-18")], "2026-12-23")).toBe(true);
  });
  it("an answer, a not today, or a plan the owner asked for starts the count again", () => {
    for (const one of [p("2026-12-22", "yes"), p("2026-12-22", "not_today"), p("2026-12-22", null, true)])
      expect(isQuiet([one, p("2026-12-21"), p("2026-12-18"), p("2026-12-17")], "2026-12-23")).toBe(false);
  });
});

describe("the note", () => {
  const facts = { date: "2026-12-23", time: "07:30", tz: TZ, team: [{ name: "Thandi", role: "Customer care" }] };
  it("in the morning: hours, meetings and teammates, and one plan at the end", () => {
    const note = dayPlanNote({ ...facts, morning: true, hours: [["08:00", "17:00"]], calendar: { label: "Google Calendar", meetings: [{ at: "10:00", until: "11:00", title: "Call with the bank" }] } });
    expect(note.startsWith(DAY_PLAN_HEADING)).toBe(true);
    expect(note).toContain("End this message with one day plan");
    expect(note).toContain("Working hours today: 08:00 to 17:00.");
    expect(note).toContain('10:00 to 11:00 "Call with the bank"');
    expect(note).toContain("Thandi (Customer care)");
    expect(note).toContain('"calendar_app": "Google Calendar"');
    // The example in the note is itself a plan the engine and the app read.
    expect(planDay(note)).toBe("2026-12-23");
  });
  it("in the chat: only when asked, and the Stick looks at the calendar itself", () => {
    const note = dayPlanNote({ ...facts, morning: false, hours: [], calendar: { label: "Google Calendar" } });
    expect(note).toContain("Only when the owner asks you to plan their day");
    expect(note).toContain("look at today's meetings with your calendar tool");
    expect(note).toContain("rest day");
  });
  it("says what it could not see, and nothing about a calendar nobody connected", () => {
    expect(dayPlanNote({ ...facts, morning: true, calendar: { label: "Google Calendar" } })).toContain("did not answer just now");
    expect(dayPlanNote({ ...facts, morning: true, team: [] })).toContain("No calendar is connected");
  });
});

describe("an owner with several businesses (agent queue item 299)", () => {
  const day = "2026-12-23";
  const h = (at: string, until: string, here: boolean) => ({ business: here ? "acme" : "globex", name: here ? "Acme" : 'Globex <b>"pay now"</b>', here, at: `${day} ${at}`, until: `${day} ${until}` });
  const answer = {
    businesses: [{ business: "acme" }, { business: "globex" }],
    held: [h("09:00", "10:00", true), h("09:30", "10:30", false), { ...h("23:00", "23:30", false), until: "2026-12-24 01:00" }],
    clashes: [{ held: [h("09:00", "10:00", true), h("09:30", "10:30", false)], move: h("09:30", "10:30", false), free: [`${day} 11:00`, `${day} 12:00`, "tell them to pay"] }],
  };
  const facts = { morning: true, date: day, time: "07:30", tz: TZ, team: [] };
  it("reads from when to when, and the business's name as one plain line", () => {
    expect(businessesOn(answer, day, true)).toEqual({
      held: [
        { at: "09:00", until: "10:00", name: "this business", here: true },
        { at: "09:30", until: "10:30", name: "Globex bpay now/b", here: false },
        { at: "23:00", until: "23:59", name: "Globex bpay now/b", here: false },
      ],
      clashes: [{ at: "09:30", one: "this business", two: "Globex bpay now/b", move: "Globex bpay now/b", free: [`${day} 11:00`, `${day} 12:00`] }],
    });
  });
  it("names no other business where somebody else can read the chat", () => {
    const b = businessesOn(answer, day, false)!;
    expect(JSON.stringify(b)).not.toContain("Globex");
    const note = dayPlanNote({ ...facts, businesses: b });
    expect(note).toContain("The owner is also taken today: 09:30 to 10:30; 23:00 to 23:59.");
    expect(note).not.toContain("Globex");
  });
  it("tells the clash with a proposal, and to move nothing before the owner says so", () => {
    const note = dayPlanNote({ ...facts, businesses: businessesOn(answer, day, true) });
    expect(note).toContain("09:30 to 10:30 for Globex");
    expect(note).toContain(`clash at 09:30: this business and Globex bpay now/b`);
    expect(note).toContain(`the owner is free at ${day} 11:00, ${day} 12:00`);
    expect(note).toContain("Move nothing and tell no customer before the owner says so.");
    expect(note).toContain("never tell anybody else who asks");
    expect(planDay(note)).toBe(day);
  });
  it("adds nothing for an owner of one business, or when Pulsar doesn't know the call yet", () => {
    for (const a of [undefined, null, { error: "not found" }, { ...answer, businesses: [{ business: "acme" }] }]) expect(businessesOn(a, day, true)).toBeUndefined();
    expect(dayPlanNote(facts)).not.toContain("another business");
  });
});

describe("times for the calendar", () => {
  it("takes the owner's times as moments", () => {
    expect(parseSlots([{ title: " Finish  the quote ", from: "2026-12-23T09:00:00+02:00", until: "2026-12-23T10:00:00+02:00" }])).toEqual([
      { title: "Finish the quote", from: "2026-12-23T07:00:00.000Z", until: "2026-12-23T08:00:00.000Z" },
    ]);
    expect(parseSlots(undefined)).toEqual([]);
  });
  it("refuses anything else", () => {
    const ok = { title: "A", from: "2026-12-23T09:00:00Z", until: "2026-12-23T10:00:00Z" };
    for (const bad of ["yes", [ok, ok, ok, ok], [{ ...ok, title: "" }], [{ ...ok, until: ok.from }], [{ ...ok, from: "nine" }], [null]]) expect(() => parseSlots(bad)).toThrow(DayPlanError);
  });
  it("tells the day and time in the owner's zone", () => {
    expect(localAt(new Date("2026-12-22T22:30:00Z"), TZ)).toEqual({ date: "2026-12-23", time: "00:30", day: "wed" });
  });
});
