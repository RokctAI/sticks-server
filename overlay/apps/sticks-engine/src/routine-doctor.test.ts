import { describe, expect, it } from "vitest";
import { NOT_RUN_MIN_SKIPS } from "./routine-busy-skip.js";
import {
  checkOptionsFrom,
  countByKind,
  diagnose,
  FAILING_RUNS,
  goneTrigger,
  LATE_MS,
  MAX_PROBLEMS,
  PROBLEM_KINDS,
  PROBLEM_MEANINGS,
  problemsOf,
  type RoutineRow,
} from "./routine-doctor.js";

const NOW = new Date("2026-12-19T12:00:00.000Z");
const MIN = 60_000;

/** A healthy hourly routine; each test changes one thing. */
const row = (over: Partial<RoutineRow> = {}): RoutineRow => ({
  id: "r1",
  botId: "s1",
  spaceId: "sp",
  active: true,
  crons: ["0 * * * *"],
  hasWatch: false,
  hasEvents: false,
  nextRunAt: new Date(NOW.getTime() + 30 * MIN),
  updatedAt: new Date("2026-12-01T00:00:00.000Z"),
  failurePaused: false,
  memberUserId: null,
  shared: true,
  hasChat: true,
  ownerOff: null,
  toolThere: true,
  chatThere: true,
  webhookKeyThere: true,
  emailThere: true,
  lastEnds: ["completed", "failed", "failed"],
  lastEndAt: new Date(NOW.getTime() - 30 * MIN),
  busySkips: 0,
  busyFirstDue: null,
  busyNotRun: false,
  ...over,
});

describe("daily routine check (queue item 89)", () => {
  it("finds nothing wrong with a healthy routine, an event-only one, or one turned off by its owner", () => {
    expect(diagnose(row(), NOW)).toBeUndefined();
    expect(diagnose(row({ crons: [], nextRunAt: null, hasEvents: true }), NOW)).toBeUndefined();
    expect(diagnose(row({ active: false, nextRunAt: null }), NOW)).toBeUndefined();
    // A member's private routine on a private Stick runs in that member's chat.
    expect(diagnose(row({ memberUserId: "u2", shared: false }), NOW)).toBeUndefined();
  });

  it("finds a routine nothing can start", () => {
    expect(diagnose(row({ crons: [], nextRunAt: null }), NOW)?.kind).toBe("no_trigger");
    expect(diagnose(row({ crons: ["  "], nextRunAt: null }), NOW)?.kind).toBe("no_trigger");
  });

  it("finds a scheduled routine or watch that will never wake", () => {
    expect(diagnose(row({ nextRunAt: null }), NOW)?.kind).toBe("no_next_run");
    expect(diagnose(row({ crons: [], hasWatch: true, nextRunAt: null }), NOW)?.kind).toBe("no_next_run");
  });

  it("finds a routine that did not run when due, but gives it an hour", () => {
    const due = new Date(NOW.getTime() - LATE_MS - MIN);
    expect(diagnose(row({ nextRunAt: due }), NOW)).toEqual({ kind: "late", since: due.toISOString() });
    expect(diagnose(row({ nextRunAt: new Date(NOW.getTime() - LATE_MS + MIN) }), NOW)).toBeUndefined();
  });

  it("does not count a tick skipped on purpose: the skip moved the next run on, so the routine is on time", () => {
    // routine-busy-skip.ts (sticks-server #377) and off duty skip a tick; upstream then sets the next due time.
    // A routine that last ran two days ago but is due again in half an hour is fine.
    expect(diagnose(row({ lastEndAt: new Date(NOW.getTime() - 48 * 60 * MIN), lastEnds: ["completed"] }), NOW)).toBeUndefined();
  });

  it("finds a routine whose Stick is busy at every tick, by the reliability report's notRun rule (queue item 122)", () => {
    const first = new Date(NOW.getTime() - 5 * 60 * MIN);
    const busy = { busySkips: NOT_RUN_MIN_SKIPS, busyFirstDue: first, busyNotRun: true };
    expect(diagnose(row(busy), NOW)).toEqual({ kind: "always_busy", since: first.toISOString() });
    // Counts from Postgres can arrive as text.
    expect(diagnose(row({ ...busy, busySkips: String(NOT_RUN_MIN_SKIPS + 10) }), NOW)?.kind).toBe("always_busy");
    // One skipped tick is the skip doing its job; a run since the first skip means the routine still gets through.
    expect(diagnose(row({ ...busy, busySkips: NOT_RUN_MIN_SKIPS - 1 }), NOW)).toBeUndefined();
    expect(diagnose(row({ ...busy, busyNotRun: false }), NOW)).toBeUndefined();
    expect(diagnose(row({ busySkips: null, busyFirstDue: null, busyNotRun: null }), NOW)).toBeUndefined();
    // A sharper problem comes first: a switched-off owner explains every skip.
    expect(diagnose(row({ ...busy, ownerOff: "2026-12-10T08:00:00.000Z" }), NOW)?.kind).toBe("owner_off");
  });

  it("finds a routine whose owner is switched off, or that has no chat to run in", () => {
    expect(diagnose(row({ ownerOff: "2026-12-10T08:00:00.000Z" }), NOW)).toEqual({ kind: "owner_off", since: "2026-12-10T08:00:00.000Z" });
    expect(diagnose(row({ memberUserId: "u2", shared: true }), NOW)?.kind).toBe("no_chat");
    expect(diagnose(row({ hasChat: false }), NOW)?.kind).toBe("no_chat");
  });

  it("finds a change watch whose MCP server was removed", () => {
    expect(diagnose(row({ crons: [], hasWatch: true, toolThere: false }), NOW)).toEqual({ kind: "tool_gone", since: null });
  });

  it("finds a routine whose event can no longer arrive, and says which event (queue item 103)", () => {
    const events = { crons: [], nextRunAt: null, hasEvents: true };
    expect(diagnose(row({ ...events, chatThere: false }), NOW)).toEqual({ kind: "trigger_gone", since: null, trigger: "chat" });
    expect(diagnose(row({ ...events, webhookKeyThere: false }), NOW)).toEqual({ kind: "trigger_gone", since: null, trigger: "webhook" });
    expect(diagnose(row({ ...events, emailThere: false }), NOW)).toEqual({ kind: "trigger_gone", since: null, trigger: "email" });
    // A scheduled routine whose event is gone still runs on time, but the event half of it is broken.
    expect(diagnose(row({ hasEvents: true, chatThere: false }), NOW)?.kind).toBe("trigger_gone");
    // The first gone event is named; a sharper problem comes first.
    expect(goneTrigger({ chatThere: true, webhookKeyThere: false, emailThere: false })).toBe("webhook");
    expect(goneTrigger({ chatThere: true, webhookKeyThere: true, emailThere: true })).toBeUndefined();
    expect(diagnose(row({ ...events, chatThere: false, ownerOff: "2026-12-10T08:00:00.000Z" }), NOW)?.kind).toBe("owner_off");
    // It comes before lateness: a gone event explains more than one missed tick.
    expect(diagnose(row({ hasEvents: true, emailThere: false, nextRunAt: new Date(NOW.getTime() - 2 * LATE_MS) }), NOW)?.kind).toBe(
      "trigger_gone",
    );
    const [problem] = problemsOf([row({ ...events, webhookKeyThere: false })], NOW);
    expect(problem).toEqual({ routine: "r1", stick: "s1", space: "sp", kind: "trigger_gone", since: null, trigger: "webhook" });
  });

  it("reads the server's team chat Stick from the same settings upstream reads", () => {
    expect(checkOptionsFrom({})).toEqual({});
    expect(checkOptionsFrom({ TEAM_CHAT_BOT_ID: " bot-1 " })).toEqual({ teamChatBotId: "bot-1" });
    expect(checkOptionsFrom({ SLACK_RAKAZO_BOT_ID: "bot-2" })).toEqual({ teamChatBotId: "bot-2" });
    expect(checkOptionsFrom({ TEAM_CHAT_BOT_ID: "bot-1", SLACK_RAKAZO_BOT_ID: "bot-2" })).toEqual({ teamChatBotId: "bot-1" });
  });

  it(`finds a routine whose last ${FAILING_RUNS} runs all failed, and one that failing runs paused`, () => {
    const last = new Date(NOW.getTime() - 10 * MIN);
    expect(diagnose(row({ lastEnds: ["failed", "failed", "failed"], lastEndAt: last }), NOW)).toEqual({ kind: "failing", since: last.toISOString() });
    expect(diagnose(row({ lastEnds: ["failed", "failed"] }), NOW)).toBeUndefined();
    expect(diagnose(row({ active: false, failurePaused: true }), NOW)?.kind).toBe("paused_by_failures");
  });

  it("gives each routine its first problem only, sorted by kind, at most MAX_PROBLEMS", () => {
    const rows = [
      row({ id: "b", nextRunAt: new Date(NOW.getTime() - 2 * LATE_MS) }),
      row({ id: "a", ownerOff: NOW, crons: [], nextRunAt: null }),
      row({ id: "c" }),
    ];
    expect(problemsOf(rows, NOW).map((p) => [p.routine, p.kind])).toEqual([
      ["a", "owner_off"],
      ["b", "late"],
    ]);
    const many = Array.from({ length: MAX_PROBLEMS + 5 }, (_, i) => row({ id: `r${i}`, nextRunAt: null }));
    expect(problemsOf(many, NOW)).toHaveLength(MAX_PROBLEMS);
  });

  it("counts every kind and says what each one means, with no names or prompts", () => {
    const counts = countByKind(problemsOf([row({ id: "x", nextRunAt: null })], NOW));
    expect(Object.keys(counts)).toEqual([...PROBLEM_KINDS]);
    expect(counts.no_next_run).toBe(1);
    for (const kind of PROBLEM_KINDS) expect(PROBLEM_MEANINGS[kind].length).toBeGreaterThan(10);
    const problem = problemsOf([row({ nextRunAt: null })], NOW)[0]!;
    expect(Object.keys(problem).sort()).toEqual(["kind", "routine", "since", "space", "stick"]);
  });
});
