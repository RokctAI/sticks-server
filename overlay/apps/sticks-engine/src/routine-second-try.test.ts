import { describe, expect, it } from "vitest";
import { STICKS_CREDITS_OUT_ERROR, STICKS_DAILY_CAP_ERROR, STICKS_PLAN_STOPPED_ERROR, STICKS_UNAVAILABLE_ERROR } from "../../../packages/core/src/runs/run-error.ts";
import { BRIEF_NAME } from "./lead-stick.js";
import { PERSONALIZE_NAME } from "./personalize.js";
import { SECOND_TRY_DELAY_MS, secondTryAfterFailure } from "./routine-second-try.js";

type Run = { trigger: string; routineId: string | null; retryOfRunId: string | null; error: string | null; name: string | null };

/** A fake SQL with one run (and its routine's name) and whether the run posted a reply. */
function fakeDb(run: Run | undefined, replied = false) {
  const query = async (text: string, values: unknown[] = []) => {
    if (text.includes("FROM runs")) {
      expect(values).toEqual(["run1"]);
      return run ? [run] : [];
    }
    if (text.includes("FROM messages")) {
      expect(values).toEqual(["t1", "run1"]);
      return replied ? [{ "?column?": 1 }] : [];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  const retries: Array<{ runId: string; at: Date }> = [];
  const retry = async (runId: string, at: Date) => {
    retries.push({ runId, at });
  };
  return { query, retry, retries };
}

const now = new Date("2026-12-14T05:30:00Z");
const failed = { runId: "run1", outcome: "failed", threadId: "t1" };
const briefRun = (over: Partial<Run> = {}): Run => ({
  trigger: "routine",
  routineId: "r1",
  retryOfRunId: null,
  error: STICKS_UNAVAILABLE_ERROR,
  name: BRIEF_NAME,
  ...over,
});

describe("a second try for a failed Morning brief or Personalise me run (queue item 76)", () => {
  it("tries a failed Morning brief again 12 minutes later", async () => {
    const db = fakeDb(briefRun());
    expect(await secondTryAfterFailure(db.query, db.retry, failed, now)).toBe(true);
    expect(db.retries).toEqual([{ runId: "run1", at: new Date(now.getTime() + SECOND_TRY_DELAY_MS) }]);
    expect(SECOND_TRY_DELAY_MS).toBe(12 * 60_000);
  });

  it("tries a failed Personalise me again, whatever broke it", async () => {
    const db = fakeDb(briefRun({ name: PERSONALIZE_NAME, error: "The model's reply could not be read." }));
    expect(await secondTryAfterFailure(db.query, db.retry, failed, now)).toBe(true);
    expect(db.retries).toHaveLength(1);
  });

  it("tries again when the run left no error text", async () => {
    const db = fakeDb(briefRun({ error: null }));
    expect(await secondTryAfterFailure(db.query, db.retry, failed, now)).toBe(true);
  });

  it("never tries a retry again, so each failed run gets one more try at most", async () => {
    const db = fakeDb(briefRun({ retryOfRunId: "run0" }));
    expect(await secondTryAfterFailure(db.query, db.retry, failed, now)).toBe(false);
    expect(db.retries).toEqual([]);
  });

  it("leaves a real credits refusal alone: a second try would only be refused again", async () => {
    for (const error of [STICKS_CREDITS_OUT_ERROR, STICKS_DAILY_CAP_ERROR, STICKS_PLAN_STOPPED_ERROR]) {
      const db = fakeDb(briefRun({ error }));
      expect(await secondTryAfterFailure(db.query, db.retry, failed, now)).toBe(false);
      expect(db.retries).toEqual([]);
    }
  });

  it("does not repeat a brief the Stick already posted", async () => {
    const db = fakeDb(briefRun(), true);
    expect(await secondTryAfterFailure(db.query, db.retry, failed, now)).toBe(false);
    expect(db.retries).toEqual([]);
  });

  it("leaves other routines, chats and finished runs to upstream", async () => {
    for (const run of [briefRun({ name: "Inbox watch" }), briefRun({ trigger: "message", routineId: null, name: null }), undefined]) {
      const db = fakeDb(run);
      expect(await secondTryAfterFailure(db.query, db.retry, failed, now)).toBe(false);
    }
    const db = fakeDb(briefRun());
    expect(await secondTryAfterFailure(db.query, db.retry, { ...failed, outcome: "completed" }, now)).toBe(false);
    expect(db.retries).toEqual([]);
  });
});
