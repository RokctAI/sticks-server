import { describe, expect, it } from "vitest";
import { STICKS_CREDITS_OUT_ERROR, STICKS_DAILY_CAP_ERROR } from "../../../packages/core/src/runs/run-error.ts";
import { accountKind, daysFrom, MAX_DAYS, NOT_RUN_MIN_SKIPS, summarise } from "./reliability.js";
import { SKIPS_KEEP_DAYS } from "./routine-busy-skip.js";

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
      outOfCredit: 0,
      creditsRefused: 0,
      failedShare: 0.6,
      starts: 3,
      jobsRestored: 4,
      routineProblems: 0,
      routineSkips: 0,
      uncheckedEnds: 0,
      uncheckedShare: 0,
    });
    expect(report.days[1]).toMatchObject({ runs: 12, stuckCancelled: 1, failedShare: 0.083 });
    expect(report.days[2]).toMatchObject({ runs: 0, starts: 1, failedShare: 0 });
    expect(report.total).toEqual({
      runs: 33,
      completed: 17,
      failed: 12,
      stuckCancelled: 1,
      outOfCredit: 0,
      creditsRefused: 0,
      failedShare: 0.406,
      starts: 4,
      jobsRestored: 4,
      routineProblems: 0,
      routineSkips: 0,
      uncheckedEnds: 0,
      uncheckedShare: 0,
    });
    expect(report.reasons).toEqual([{ reason: "Bot has no computer", count: 6 }]);
    expect(report.deadJobs).toEqual([{ name: "history.compact", count: 1 }]);
    expect(report.routines).toBeNull();
    expect(report.skips).toEqual([]);
    expect(report.unchecked).toEqual([]);
    expect(report.uncheckedTools).toEqual([]);
    expect(report.account).toEqual({ outOfCredit: 0, creditsRefused: 0, lastOutOfCredit: null, runs: [] });
  });

  it("counts out-of-credit runs on the account line, apart from engine failures (queue item 95)", () => {
    // 17 Dec as item 85 read it live: 14 ended, 7 failed, every one out of credit on the model account.
    const report = summarise(
      [
        { day: "2026-12-17", status: "completed", stuck: false, account: null, count: 7 },
        { day: "2026-12-17", status: "failed", stuck: false, account: "model", count: 7 },
        { day: "2026-12-18", status: "completed", stuck: false, account: null, count: 6 },
        { day: "2026-12-18", status: "failed", stuck: false, account: null, count: 1 },
        { day: "2026-12-18", status: "failed", stuck: false, account: "credits", count: 2 },
        { day: "2026-12-18", status: "cancelled", stuck: true, account: null, count: 1 },
      ],
      [],
      [
        { reason: "Your credit balance is too low to access the Anthropic API.", count: 7 },
        { reason: "Model call failed", count: 1 },
      ],
      [],
      [],
      null,
      [
        { id: "run-7", at: new Date("2026-12-17T21:00:00Z") },
        { id: "run-6", at: "2026-12-17T20:00:00.000Z" },
      ],
    );
    expect(report.days[0]).toMatchObject({ failed: 7, outOfCredit: 7, creditsRefused: 0, failedShare: 0 });
    // 1 failed + 1 stuck of 8 ended once the 2 credit refusals are left out.
    expect(report.days[1]).toMatchObject({ failed: 3, outOfCredit: 0, creditsRefused: 2, failedShare: 0.25 });
    expect(report.total).toMatchObject({ failed: 10, outOfCredit: 7, creditsRefused: 2, failedShare: round(2 / 15) });
    expect(report.reasons).toEqual([{ reason: "Model call failed", count: 1 }]);
    expect(report.account).toEqual({
      outOfCredit: 7,
      creditsRefused: 2,
      lastOutOfCredit: "2026-12-17T21:00:00.000Z",
      runs: [
        { id: "run-7", at: "2026-12-17T21:00:00.000Z" },
        { id: "run-6", at: "2026-12-17T20:00:00.000Z" },
      ],
    });
  });

  it("a day where every run ran out of credit has no engine failures", () => {
    const report = summarise([{ day: "2026-12-17", status: "failed", stuck: false, account: "model", count: 3 }], [], [], []);
    expect(report.days[0]).toMatchObject({ failed: 3, outOfCredit: 3, failedShare: 0 });
    expect(report.total.failedShare).toBe(0);
  });

  it("tells a model account out of credit from the business's own credits and from other errors", () => {
    expect(accountKind("Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.")).toBe("model");
    expect(accountKind("429 {\"error\":{\"type\":\"insufficient_quota\"}}")).toBe("model");
    expect(accountKind("You exceeded your current quota, please check your plan and billing details.")).toBe("model");
    expect(accountKind(STICKS_CREDITS_OUT_ERROR)).toBe("credits");
    expect(accountKind(STICKS_DAILY_CAP_ERROR)).toBe("credits");
    expect(accountKind("Model call failed")).toBeNull();
    expect(accountKind("Bot has no computer")).toBeNull();
    expect(accountKind(null)).toBeNull();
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
      [],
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

  it("counts runs that ended with a change no check followed, and their share, per day and per Stick (queue item 102)", () => {
    const report = summarise(
      [
        { day: "2026-12-20", status: "completed", stuck: false, count: 8 },
        { day: "2026-12-20", status: "failed", stuck: false, count: 2 },
        // Still running: not ended, so not in the share.
        { day: "2026-12-20", status: "running", stuck: false, count: 1 },
        { day: "2026-12-21", status: "completed", stuck: false, count: 4 },
      ],
      [],
      [],
      [],
      [],
      null,
      [],
      [],
      [
        { day: "2026-12-20", stick: "s1", runs: 6, unchecked: "3" },
        { day: "2026-12-20", stick: "s2", runs: 4, unchecked: 1 },
        { day: "2026-12-21", stick: "s1", runs: 2, unchecked: 0 },
        // A Stick that always checks is left out of the per-Stick list.
        { day: "2026-12-21", stick: "s3", runs: 2, unchecked: 0 },
      ],
      [
        { tool: "write_file", count: "3" },
        { tool: "create_invoice", count: 1 },
      ],
    );
    expect(report.days.map((d) => [d.day, d.uncheckedEnds, d.uncheckedShare])).toEqual([
      ["2026-12-20", 4, 0.4],
      ["2026-12-21", 0, 0],
    ]);
    expect(report.total).toMatchObject({ uncheckedEnds: 4, uncheckedShare: round(4 / 14) });
    expect(report.unchecked).toEqual([
      {
        stick: "s1",
        runs: 8,
        unchecked: 3,
        share: 0.375,
        days: [
          { day: "2026-12-20", runs: 6, unchecked: 3, share: 0.5 },
          { day: "2026-12-21", runs: 2, unchecked: 0, share: 0 },
        ],
      },
      { stick: "s2", runs: 4, unchecked: 1, share: 0.25, days: [{ day: "2026-12-20", runs: 4, unchecked: 1, share: 0.25 }] },
    ]);
    expect(report.uncheckedTools).toEqual([
      { tool: "write_file", count: 3 },
      { tool: "create_invoice", count: 1 },
    ]);
    // Unchecked ends are not failures: the failed share is the engine's alone.
    expect(report.days[0]?.failedShare).toBe(0.2);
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

const round = (n: number) => Math.round(n * 1000) / 1000;
