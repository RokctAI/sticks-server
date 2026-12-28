import { describe, expect, it } from "vitest";
import { firstOf } from "./given-routines.js";
import { BRIEF_CRON, briefPrompt } from "./lead-stick.js";
import { localDay, weekendOf, weekendWords } from "./weekend-brief.js";

const TZ = "Africa/Johannesburg";
const at = (iso: string) => new Date(iso);

describe("the morning brief at the weekend (Ray 2026-12-27)", () => {
  it("knows the weekend that is on, else the next one, by the business's own date", () => {
    for (const day of ["2026-12-28", "2027-01-01", "2027-01-02", "2027-01-03"]) expect(weekendOf(localDay(TZ, at(`${day}T10:00:00Z`)))).toBe("2027-01-02");
    // Sunday 23:00 in UTC is Monday in South Africa.
    expect(weekendOf(localDay(TZ, at("2026-12-27T23:00:00Z")))).toBe("2027-01-02");
    expect(weekendOf(localDay("UTC", at("2026-12-27T23:00:00Z")))).toBe("2026-12-26");
  });

  it("the question names the days and the time, and isn't asked when no brief would come", () => {
    const friday = at("2027-01-01T13:00:00Z");
    expect(weekendWords([BRIEF_CRON], TZ, friday)).toEqual({
      text: "Do you want the morning brief this weekend?",
      detail: "It comes on Saturday and Sunday at 07:30. If you don't answer, I send it.",
      until: at("2027-01-02T05:30:00Z"),
    });
    expect(weekendWords(["0 9 * * 0"], TZ, friday)?.detail).toContain("on Sunday at 09:00");
    expect(weekendWords(["0 6 * * 1-6"], TZ, friday)?.detail).toContain("on Saturday at 06:00");
    expect(weekendWords(["30 7 * * 1-5"], TZ, friday)).toBeUndefined();
  });

  it("a schedule that moves loses no day and gives none twice", () => {
    const next = (iso: string) => at(iso);
    // 08:00 at home: today's 09:30 is still to come and 07:30 is past, so today's stays once.
    expect(firstOf(at("2026-12-29T07:30:00Z"), next("2026-12-30T05:30:00Z"), TZ, at("2026-12-29T06:00:00Z"))).toEqual(at("2026-12-29T07:30:00Z"));
    // 06:00 at home: both are to come today, so only the new time.
    expect(firstOf(at("2026-12-29T07:30:00Z"), next("2026-12-29T05:30:00Z"), TZ, at("2026-12-29T04:00:00Z"))).toEqual(at("2026-12-29T05:30:00Z"));
    // Friday afternoon: the old one is Monday, the new one Saturday.
    expect(firstOf(at("2027-01-04T07:30:00Z"), next("2027-01-02T05:30:00Z"), TZ, at("2027-01-01T12:00:00Z"))).toEqual(at("2027-01-02T05:30:00Z"));
    // West of UTC the old time is earlier on the same day: the new time alone.
    expect(firstOf(at("2026-12-29T07:30:00Z"), next("2026-12-29T12:30:00Z"), "America/New_York", at("2026-12-29T06:00:00Z"))).toEqual(at("2026-12-29T12:30:00Z"));
  });

  it("the brief's words read right on a Saturday, a Sunday and a Monday, and it doesn't repeat one that was asked for", () => {
    const words = briefPrompt("owner");
    expect(words).toContain("called by the name of that day");
    expect(words).toContain("give the last day it was open instead");
    expect(words).toContain("After days without a brief, give each of those days");
    expect(words).toContain("already gave the owner this brief today because they asked for it");
    // The two marks by which an unedited brief is found and gets new words (lead-stick.ts).
    expect(words).toMatch(/^Morning brief for the owner\./);
    expect(words).toContain("End with one line on what you will keep watching.");
  });
});
