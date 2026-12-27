import { describe, expect, it } from "vitest";
import { toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import { defaultCompanyHours } from "./duty.js";
import { CLASH, freeOn, MOST_DAYS, NOT_THE_CHIEF, ONLY_THE_OWNER, OWNER_TIME_PATH, ownerFreeTime, type OwnerTimeDeps, ownerTimes, type TimeFacts } from "./owner-time.js";
import { hiddenStickTools, stickToolRequest } from "./stick-tools.js";

// Pulsar's answer (core pulsar/owner_calendar.py days) for a Monday and a Tuesday: two businesses, one clash.
const BAKERY = { business: "bakery", name: "Bakery", here: true, at: "2026-12-28 10:00", until: "2026-12-28 11:00", doctype: "CRM Meeting Booking", record: "MB-1", title: "Lindiwe Khumalo" };
const SCHOOL = { business: "school", name: "Evening School", here: false, at: "2026-12-28 10:30", until: "2026-12-28 12:00" };
const LATE = { ...SCHOOL, at: "2026-12-28 22:00", until: "2026-12-29 09:00" };
const ANSWER = {
  from: "2026-12-28", days: 2,
  businesses: [{ business: "bakery", name: "Bakery", here: true, read: true }, { business: "school", name: "Evening School", here: false, read: true }],
  held: [BAKERY, SCHOOL, LATE],
  clashes: [{ held: [BAKERY, SCHOOL], move: { business: "bakery", name: "Bakery", here: true, at: BAKERY.at }, free: ["2026-12-28 13:00", "2026-12-29 10:00"] }],
};
const FACTS: TimeFacts = { hours: defaultCompanyHours("Africa/Johannesburg"), named: true, now: "2026-12-26 20:00" };
const open = FACTS.hours!.days.mon![0]![0];
const close = FACTS.hours!.days.mon![0]![1];
type Day = { day: string; weekday: string; working_hours?: string[]; free?: Array<{ at: string; until: string }>; taken: Array<Record<string, string>> };
const read = (answer: unknown = ANSWER, facts: Partial<TimeFacts> = {}) => {
  const got = ownerTimes(answer, { ...FACTS, ...facts })!;
  return { ...got, days: got.days as Day[], clashes: got.clashes as Array<Record<string, unknown>>, note: String(got.note) };
};

describe("when the owner is free (agent queue item 782)", () => {
  it("gives the free times of each day in working hours, around every business", () => {
    const [monday, tuesday] = read().days;
    expect(monday).toMatchObject({ day: "2026-12-28", weekday: "mon", working_hours: [`${open} to ${close}`] });
    expect(monday!.free).toEqual([{ at: open, until: "10:00" }, { at: "12:00", until: close }]);
    expect(monday!.taken).toEqual([
      { at: "10:00", until: "11:00", for: "this business", what: "Lindiwe Khumalo" },
      { at: "10:30", until: "12:00", for: "Evening School" },
      { at: "22:00", until: "24:00", for: "Evening School" },
    ]);
    // What began the evening before still holds the morning.
    expect(tuesday!.taken).toEqual([{ at: "00:00", until: "09:00", for: "Evening School" }]);
    expect(tuesday!.free).toEqual([{ at: "09:00", until: close }]);
  });

  it("a free time is never in the past, on a rest day, or shorter than a quarter hour", () => {
    expect(read(ANSWER, { now: "2026-12-28 14:20" }).days[0]!.free).toEqual([{ at: "14:20", until: close }]);
    expect(read(ANSWER, { now: "2026-12-29 09:30" }).days.map((d) => d.free)).toEqual([[], [{ at: "09:30", until: close }]]);
    expect(read({ ...ANSWER, from: "2026-12-27", days: 1, held: [], clashes: [] }).days[0]).toMatchObject({ weekday: "sun", working_hours: [], free: [] });
    expect(freeOn([["08:00", "12:00"], ["13:00", "17:00"]], [{ at: "11:00", until: "14:00" }, { at: "08:10", until: "09:00" }, { at: "08:30", until: "08:40" }])).toEqual([
      { at: "09:00", until: "11:00" }, { at: "14:00", until: "17:00" },
    ]);
  });

  it("without working hours it says only when the owner is taken", () => {
    const got = read(ANSWER, { hours: null });
    expect(got.days[0]).not.toHaveProperty("free");
    expect(got.note).toContain("no working hours set");
  });

  it("a clash says which was booked last, the record to look up, and the times it could move to", () => {
    const got = read();
    expect(got.clashes).toEqual([{
      times: ["2026-12-28 10:00 to 11:00, this business", "2026-12-28 10:30 to 12:00, Evening School"],
      booked_last: "this business", yours_to_move: true, doctype: "CRM Meeting Booking", record: "MB-1", could_move_to: ["2026-12-28 13:00", "2026-12-29 10:00"],
    }]);
    expect(got.note).toContain(CLASH);
    for (const part of ["Send nothing and move nothing before the owner says yes", "never why", "other business's own chief of staff writes it"]) expect(CLASH).toContain(part);
    const theirs = read({ ...ANSWER, clashes: [{ ...ANSWER.clashes[0], move: { name: "Evening School", here: false, at: SCHOOL.at } }] });
    expect(theirs.clashes[0]).toMatchObject({ booked_last: "Evening School", yours_to_move: false });
    expect(theirs.clashes[0]).not.toHaveProperty("record");
    expect(read({ ...ANSWER, clashes: [] }).note).not.toContain(CLASH);
  });

  it("where others read the chat, the other business and the names stay out of it", () => {
    const answer = { ...ANSWER, businesses: ANSWER.businesses.map((b) => ({ ...b, read: b.here })) };
    const got = read(answer, { named: false });
    expect(JSON.stringify(got)).not.toMatch(/Evening School|Lindiwe/);
    expect(got.days[0]!.taken[1]).toEqual({ at: "10:30", until: "12:00", for: "not free" });
    expect(got.note).toContain("Part of the calendar could not be read");
    expect(read(answer).note).toContain("Evening School could not be read");
  });

  it("is a tool of every chief of staff's run: it reads, asks no approval, and its titles count as text from outside", () => {
    expect(hiddenStickTools(new Set())).not.toContain("owner_free_time");
    expect(toolRequiresApproval("owner_free_time", false, true)).toBe(false);
    expect(toolResultTaintsRun("owner_free_time")).toBe(true);
    expect(stickToolRequest("owner_free_time", { day: "2026-12-28", days: 2, stick_id: "other" }, { stickId: "s1", threadId: "t1" }, new Set())).toMatchObject({
      method: "POST", path: OWNER_TIME_PATH, body: { day: "2026-12-28", days: 2, stick_id: "s1" },
    });
  });
});

describe("owner_free_time", () => {
  const asked: Array<{ who: string | undefined; cmd: string; payload: unknown }> = [];
  const deps = (answer: unknown, more: Partial<OwnerTimeDeps> = {}): OwnerTimeDeps => ({
    isChief: async (s) => s === "chief",
    gateway: async (_stick, who) => async (cmd, payload) => {
      asked.push({ who, cmd, payload });
      if (answer instanceof Error) throw answer;
      return answer;
    },
    facts: async () => FACTS,
    ...more,
  });

  it("asks Pulsar in the name of the owner who asked", async () => {
    expect((await ownerFreeTime(deps(ANSWER), "chief", "thabo@bakery.test", { day: "2026-12-28", days: 2 })).status).toBe(200);
    expect(asked.at(-1)).toEqual({ who: "thabo@bakery.test", cmd: "api.my_calendar.days", payload: { day: "2026-12-28", count: 2 } });
    expect((await ownerFreeTime(deps(ANSWER), "chief", "thabo@bakery.test", {})).status).toBe(200);
    expect(asked.at(-1)!.payload).toEqual({ count: 1 });
  });

  it("reads nothing for another Stick, on nobody's word, or for a day that is none", async () => {
    const before = asked.length;
    expect(await ownerFreeTime(deps(ANSWER), "clerk", "thabo@bakery.test", {})).toEqual({ status: 403, body: { error: NOT_THE_CHIEF } });
    for (const who of [undefined, " "]) expect(await ownerFreeTime(deps(ANSWER), "chief", who, {})).toEqual({ status: 403, body: { error: ONLY_THE_OWNER } });
    for (const body of [{ day: "Thursday" }, { day: "2026-02-30" }, { days: 0 }, { days: MOST_DAYS + 1 }, { days: "many" }]) {
      expect((await ownerFreeTime(deps(ANSWER), "chief", "thabo@bakery.test", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await ownerFreeTime(deps(ANSWER, { gateway: async () => undefined }), "chief", "thabo@bakery.test", {})).status).toBe(503);
    expect(asked).toHaveLength(before);
  });

  it("passes a refusal on in Pulsar's words, and never says free when nothing came", async () => {
    expect(await ownerFreeTime(deps({ message: "Only whoever runs this business has a calendar here." }), "chief", "ben@bakery.test", {})).toEqual({
      status: 400, body: { error: "Only whoever runs this business has a calendar here." },
    });
    for (const answer of [undefined, null, "x", {}, new Error("down")]) expect((await ownerFreeTime(deps(answer), "chief", "thabo@bakery.test", {})).body.error).toContain("did not answer");
  });
});
