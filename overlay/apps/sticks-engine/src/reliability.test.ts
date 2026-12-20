import { describe, expect, it } from "vitest";
import { SKIPS_KEEP_DAYS } from "./routine-busy-skip.js";
import { daysFrom, MAX_DAYS, NOT_RUN_MIN_SKIPS, summarise } from "./reliability.js";

describe("reliability report (Ray 2026-12-19: proof that Sticks fail less)", () => {
  it("counts runs, failures and stuck cancels per day, and the failed share of runs that ended", () => {
    const report = summarise(
      [
        { day: "2026-12-10", status: "completed", stuck: false, count: 8 },
        { day: "2026-12-10", status: "failed", stuck: false, count: "12" },
        { day: "2026-12-10", status: "waiting_input", stuck: false, count: 1 },
        { day: "2026-12-11", status: "completed", stuck: false, count: 9 },
        { day: "2026-12-11", status: "cancelled", stuck: true, count: 1 },
        // A person's stop is not a failure.
        { day: "2026-12-11", status: "cancelled", stuck: false, count: 2 },
      ],
      [
        { day: "2026-12-10", starts: 3, restored: "4" },
        { day: "2026-12-12", starts: 1, restored: 0 },
      ],
      [{ reason: "Bot has no computer", count: "6" }],
      [{ name: "history.compact", count: 1 }],
    );
    expect(report.days.map((d) => d.day)).toEqual(["2026-12-10", "2026-12-11", "2026-12-12"]);
    expect(report.days[0]).toEqual({
      day: "2026-12-10",
      runs: 21,
      completed: 8,
      failed: 12,
      stuckCancelled: 0,
      failedShare: 0.6,
      starts: 3,
      jobsRestored: 4,
      routineProblems: 0,
      routineSkips: 0,
    });
    expect(report.days[1]).toMatchObject({ runs: 12, stuckCancelled: 1, failedShare: 0.083 });
    expect(report.days[2]).toMatchObject({ runs: 0, starts: 1, failedShare: 0 });
    expect(report.total).toEqual({
      runs: 33,
      completed: 17,
      failed: 12,
      stuckCancelled: 1,
      failedShare: 0.406,
      starts: 4,
      jobsRestored: 4,
      routineProblems: 0,
      routineSkips: 0,
    });
    expect(report.reasons).toEqual([{ reason: "Bot has no computer", count: 6 }]);
    expect(report.deadJobs).toEqual([{ name: "history.compact", count: 1 }]);
    expect(report.routines).toBeNull();
    expect(report.skips).toEqual([]);
  });

  it("adds what the daily routine check found (queue item 89)", () => {
    const check = {
      checkedAt: "2026-12-12T03:00:00.000Z",
      routines: 9,
      problems: [
        { routine: "r1", stick: "s1", space: "sp", kind: "late" as const, since: "2026-12-11T09:00:00.000Z" },
        { routine: "r2", stick: "s1", space: "sp", kind: "late" as const, since: "2026-12-11T10:00:00.000Z" },
        { routine: "r3", stick: "s2", space: "sp", kind: "tool_gone" as const, since: null },
      ],
    };
    const report = summarise(
      [{ day: "2026-12-11", status: "completed", stuck: false, count: 2 }],
      [],
      [],
      [],
      [
        { day: "2026-12-11", problems: 1 },
        { day: "2026-12-12", problems: 3 },
      ],
      check,
    );
    expect(report.days.map((d) => [d.day, d.routineProblems])).toEqual([
      ["2026-12-11", 1],
      ["2026-12-12", 3],
    ]);
    expect(report.total.routineProblems).toBe(4);
    expect(report.routines?.problems).toHaveLength(3);
    expect(report.routines?.byKind).toMatchObject({ late: 2, tool_gone: 1, owner_off: 0 });
    expect(report.routines?.meanings.late).toContain("did not run");
  });

  it("counts routine ticks skipped while a Stick was busy, per day and per Stick (queue item 101)", () => {
    const report = summarise(
      [{ day: "2026-12-11", status: "completed", stuck: false, count: 2 }],
      [],
      [],
      [],
      [],
      null,
      [
        // s1's inbox watch is skipped at every tick and has not run since: it shows under notRun.
        { day: "2026-12-11", stick: "s1", routine: "inbox", skips: 20, notRun: true },
        { day: "2026-12-12", stick: "s1", routine: "inbox", skips: "24", notRun: true },
        // Skipped, but it ran since: fine.
        { day: "2026-12-12", stick: "s1", routine: "calendar", skips: 3, notRun: false },
        // Skipped once and not run yet: one skip is not enough to say it never runs.
        { day: "2026-12-12", stick: "s2", routine: "news", skips: 1, notRun: true },
      ],
    );
    expect(report.days.map((d) => [d.day, d.routineSkips])).toEqual([
      ["2026-12-11", 20],
      ["2026-12-12", 28],
    ]);
    expect(report.days[1]).toMatchObject({ runs: 0, failedShare: 0 });
    expect(report.total.routineSkips).toBe(48);
    expect(report.skips).toEqual([
      {
        stick: "s1",
        skips: 47,
        routines: 2,
        notRun: ["inbox"],
        days: [
          { day: "2026-12-11", skips: 20 },
          { day: "2026-12-12", skips: 27 },
        ],
      },
      { stick: "s2", skips: 1, routines: 1, notRun: [], days: [{ day: "2026-12-12", skips: 1 }] },
    ]);
    expect(NOT_RUN_MIN_SKIPS).toBe(2);
  });

  it("keeps skip counts as long as the longest report", () => {
    expect(SKIPS_KEEP_DAYS).toBe(MAX_DAYS);
  });

  it("reads the days asked for, 7 by default, at most MAX_DAYS", () => {
    expect(daysFrom(undefined)).toBe(7);
    expect(daysFrom("abc")).toBe(7);
    expect(daysFrom("0")).toBe(7);
    expect(daysFrom("30")).toBe(30);
    expect(daysFrom("1000")).toBe(MAX_DAYS);
  });
});
