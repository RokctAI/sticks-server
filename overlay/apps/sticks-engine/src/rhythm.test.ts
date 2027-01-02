import { describe, expect, it } from "vitest";
import { fakeGivenRoutines } from "./given-routines-fake.js";
import type { OnboardingState } from "./onboarding-gate.js";
import { MEETINGS, meetingsFor, officeHours, syncRhythm } from "./rhythm.js";

const lead = { id: "cos", spaceId: "s1", userId: "u1" };

function fakeDb(people: number) {
  const routines: Array<{ id: string; name: string; active: boolean; crons: string[]; timezone?: string }> = [];
  const paused = new Set<string>();
  let n = people;
  const given = fakeGivenRoutines((id) => routines.some((r) => r.id === id));
  const query = async (text: string, v: unknown[] = []) => {
    const known = given(text, v);
    if (known) return known;
    if (text.startsWith("SELECT COALESCE(d.hours, c.hours)")) return [];
    if (text.startsWith("SELECT id FROM routines")) return routines.filter((r) => r.name === v[1]);
    if (text.startsWith("SELECT id, active, crons, timezone FROM routines")) return routines.filter((r) => r.id === v[0]);
    if (text.includes("INSERT INTO routines")) { routines.push({ id: String(v[0]), name: String(v[4]), active: true, crons: v[6] as string[], timezone: String(v[7]) }); return [{ id: v[0] }]; }
    if (text.startsWith("UPDATE routines SET active = false")) { routines.find((r) => r.id === v[0])!.active = false; return []; }
    if (text.startsWith("UPDATE routines SET active = true")) { routines.find((r) => r.id === v[0])!.active = true; return []; }
    if (text.startsWith("INSERT INTO sticks_rhythm_paused")) { paused.add(String(v[0])); return []; }
    if (text.startsWith("DELETE FROM sticks_rhythm_paused")) return paused.delete(String(v[0])) ? [{ routine_id: v[0] }] : [];
    return [];
  };
  return { query, routines, people: async () => n, setPeople: (x: number) => { n = x; } };
}

const wake = async () => 0;
const done = async (): Promise<OnboardingState> => "done";
const TZ = "Africa/Johannesburg";

describe("meeting rhythm grows with headcount (Ray 2026-12-11)", () => {
  it("solo or two people: only the Friday report; 3: Monday meeting; 6: daily huddle", () => {
    expect(meetingsFor(1)).toEqual(["Friday report"]);
    expect(meetingsFor(2)).toEqual(["Friday report"]);
    expect(meetingsFor(3)).toEqual(["Friday report", "Monday team meeting"]);
    expect(meetingsFor(6)).toEqual(["Friday report", "Monday team meeting", "Morning huddle"]);
  });

  it("times follow office hours", () => {
    const h = officeHours({ tz: TZ, days: { mon: [["07:30", "16:00"]], fri: [["07:30", "14:00"]] } });
    expect(MEETINGS.find((m) => m.name === "Monday team meeting")!.cron(h)).toBe("30 8 * * 1");
    expect(MEETINGS.find((m) => m.name === "Morning huddle")!.cron(h)).toBe("45 7 * * 2-5");
    expect(MEETINGS.find((m) => m.name === "Friday report")!.cron(h)).toBe("0 12 * * 5");
    expect(MEETINGS.find((m) => m.name === "Monday team meeting")!.cron(officeHours(null))).toBe("0 9 * * 1");
  });

  it("switches meetings on and off as people join and leave, and leaves an owner's pause alone", async () => {
    const db = fakeDb(6);
    expect((await syncRhythm(db.query, [lead], db.people, done, TZ, wake)).added).toBe(3);
    db.setPeople(2);
    expect((await syncRhythm(db.query, [lead], db.people, done, TZ, wake)).paused).toBe(2);
    expect(db.routines.filter((r) => r.active).map((r) => r.name)).toEqual(["Friday report"]);
    db.routines.find((r) => r.name === "Friday report")!.active = false; // the owner pauses it
    db.setPeople(6);
    const back = await syncRhythm(db.query, [lead], db.people, done, TZ, wake);
    expect(back.resumed).toBe(2);
    expect(db.routines.find((r) => r.name === "Friday report")!.active).toBe(false);
  });

  it("a meeting the owner deleted stays deleted when people join again, and one they made themselves is theirs (agent queue item 1149)", async () => {
    const db = fakeDb(6);
    await syncRhythm(db.query, [lead], db.people, done, TZ, wake);
    db.routines.splice(db.routines.findIndex((r) => r.name === "Morning huddle"), 1);
    expect(await syncRhythm(db.query, [lead], db.people, done, TZ, wake)).toEqual({ added: 0, paused: 0, resumed: 0 });
    // Asked for in the chat, under the same name: headcount doesn't switch it.
    db.routines.push({ id: "own", name: "Morning huddle", active: true, crons: ["0 9 * * 1-5"], timezone: TZ });
    db.setPeople(2);
    expect((await syncRhythm(db.query, [lead], db.people, done, TZ, wake)).paused).toBe(1);
    expect(db.routines.filter((r) => r.active).map((r) => r.id)).toContain("own");
    db.setPeople(6);
    expect(await syncRhythm(db.query, [lead], db.people, done, TZ, wake)).toEqual({ added: 0, paused: 0, resumed: 1 });
  });

  it("leaves a space alone when Pulsar cannot be asked", async () => {
    const db = fakeDb(6);
    expect(await syncRhythm(db.query, [lead], async () => undefined, done, TZ, wake)).toEqual({ added: 0, paused: 0, resumed: 0 });
  });

  it("the Monday meeting and huddle wait for onboarding and come back once it is done; the Friday report runs", async () => {
    const db = fakeDb(6);
    let state: OnboardingState = "waiting";
    const onboarding = async () => state;
    expect((await syncRhythm(db.query, [lead], db.people, onboarding, TZ, wake)).added).toBe(1);
    expect(db.routines.map((r) => r.name)).toEqual(["Friday report"]);
    state = "done";
    expect((await syncRhythm(db.query, [lead], db.people, onboarding, TZ, wake)).added).toBe(2);
    state = "waiting";
    expect((await syncRhythm(db.query, [lead], db.people, onboarding, TZ, wake)).paused).toBe(2);
    expect(db.routines.filter((r) => r.active).map((r) => r.name)).toEqual(["Friday report"]);
    state = "done";
    expect((await syncRhythm(db.query, [lead], db.people, onboarding, TZ, wake)).resumed).toBe(2);
  });

  it("leaves a space alone when Pulsar cannot say whether onboarding is done", async () => {
    const db = fakeDb(6);
    expect(await syncRhythm(db.query, [lead], db.people, async () => "unknown" as const, TZ, wake)).toEqual({ added: 0, paused: 0, resumed: 0 });
  });

  it("people are not pulled into chat: assigned Sticks attend by proxy", () => {
    expect(MEETINGS.find((m) => m.name === "Monday team meeting")!.prompt).toContain("attend by proxy");
    expect(MEETINGS.map((m) => m.prompt).join(" ")).not.toMatch(/ROKCT|Rakazo/);
  });
});
