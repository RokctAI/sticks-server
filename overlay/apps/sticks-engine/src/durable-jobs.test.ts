import type { BackgroundJobHandlers } from "../../../packages/adapter-kit/src/index.ts";
import { createDb } from "../../../packages/db/src/index.ts";
import { unwrapJobPayload } from "../../../packages/logging/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { InMemoryJobQueue, jobJournals, jobRetryDelayMs } from "../../../packages/adapters/src/runs/wakeups/in-memory-job-queue.ts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  deadJobs,
  ensureDurableJobsTable,
  errorLine,
  journaledFrom,
  pruneDeadJobs,
  queuedJobs,
  replayDeadJobs,
  restoreJobs,
  sqlJobJournal,
} from "./durable-jobs.js";

// Ray 2026-12-19, "make sticks stable than" upstream: a restart (every deploy is one) must not lose a job, and a job
// that fails once must be tried again. Each test plays a restart: the first queue closes as the engine does on
// SIGTERM, a second queue on the same table takes over, as the next engine does.

describe("durable jobs: pure parts", () => {
  it("keeps the first line of an error, cut short", () => {
    expect(errorLine(new Error("first line\nsecond line"))).toBe("first line");
    expect(errorLine("x".repeat(500))).toHaveLength(300);
    expect(errorLine(undefined)).toBe("");
  });

  it("reads a table row back as the queue's job", () => {
    expect(
      journaledFrom({
        id: "key:k",
        version: "v",
        name: "routine.retry",
        payload: '{"payload":{"runId":"r"}}',
        available_at: "2026-12-19T10:00:00.000Z",
        replace_key: "k",
        queue_name: null,
        attempts: "2",
        max_attempts: 25,
      }),
    ).toEqual({
      id: "key:k",
      version: "v",
      name: "routine.retry",
      payload: { payload: { runId: "r" } },
      availableAt: new Date("2026-12-19T10:00:00.000Z"),
      replaceKey: "k",
      attempts: 2,
      maxAttempts: 25,
    });
  });
});

describe("durable jobs on Postgres", () => {
  let pg: DisposablePostgres;
  let db: ReturnType<typeof createDb>;
  const sql = async (text: string, values: unknown[] = []) => (await db.pool.query(text, values)).rows as unknown[];

  beforeAll(async () => {
    pg = await startPostgres();
    db = createDb(pg.getConnectionUri(), { poolMax: 3 });
    await ensureDurableJobsTable(sql);
    // A shared CI database can hold jobs an engine test left queued; each test here starts from an empty table.
    await sql(`DELETE FROM sticks_jobs`);
  }, 600_000);

  afterEach(async () => {
    vi.useRealTimers();
    jobJournals.length = 0;
    await sql(`DELETE FROM sticks_jobs`);
  });

  afterAll(async () => {
    await db?.pool.end();
    await pg?.stop();
  });

  const start = async (handlers: Partial<BackgroundJobHandlers>, journal = true) => {
    jobJournals.length = 0;
    if (journal) jobJournals.push(sqlJobJournal(sql));
    const queue = new InMemoryJobQueue();
    await queue.start(handlers as BackgroundJobHandlers);
    return queue;
  };

  it("a restart before a delayed job is due: upstream's memory queue loses it, the journal brings it back", async () => {
    const due = () => new Date(Date.now() + 200);
    const job = (runId: string) => ({ name: "routine.retry" as const, payload: { runId }, availableAt: due(), replaceKey: `routine.retry:${runId}` });

    // Without a journal (upstream's in-memory driver): the job is gone after the restart.
    const lostFirst = await start({}, false);
    await lostFirst.enqueue(job("without-journal"));
    await lostFirst.close();
    const lostRan = vi.fn(async () => undefined);
    const lostSecond = await start({ "routine.retry": lostRan }, false);
    expect(await restoreJobs(sql, lostSecond)).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(lostRan).not.toHaveBeenCalled();
    await lostSecond.close();

    // With the journal: the next process runs it when it is due, then forgets it.
    const first = await start({});
    await first.enqueue(job("with-journal"));
    await first.close();
    expect((await queuedJobs(sql)).map((j) => j.id)).toEqual(["key:routine.retry:with-journal"]);
    const ran = vi.fn(async () => undefined);
    const second = await start({ "routine.retry": ran });
    expect(await restoreJobs(sql, second)).toBe(1);
    await vi.waitFor(() => expect(ran).toHaveBeenCalledWith({ runId: "with-journal" }, undefined, { number: 1, max: 25 }), { timeout: 3_000 });
    await second.journalFlushed();
    expect(await queuedJobs(sql)).toEqual([]);
    await second.close();
  });

  it("a job that failed once is tried again, even across a restart, with the tries it had used", async () => {
    const failing = vi.fn(async () => {
      throw new Error("pulsar unreachable");
    });
    const first = await start({ "history.compact": failing });
    await first.enqueue({ name: "history.compact", payload: { threadId: "t" }, maxAttempts: 5 });
    await vi.waitFor(() => expect(failing).toHaveBeenCalledTimes(1));
    await first.journalFlushed();
    await first.close();
    const [kept] = await queuedJobs(sql);
    expect(kept?.attempts).toBe(1);
    expect(kept!.availableAt!.getTime()).toBeGreaterThan(Date.now() + jobRetryDelayMs(1) - 2_000);

    const ok = vi.fn(async () => undefined);
    const second = await start({ "history.compact": ok });
    // Due in about 3 seconds: bring it forward so the test need not wait.
    expect(second.restore([{ ...kept!, availableAt: new Date() }])).toBe(1);
    await vi.waitFor(() => expect(ok).toHaveBeenCalledWith({ threadId: "t" }, undefined, { number: 2, max: 5 }));
    await second.journalFlushed();
    expect(await queuedJobs(sql)).toEqual([]);
    await second.close();
  });

  it("keeps a job that gave up as dead, lists it without its payload, and replays it once", async () => {
    let fail = true;
    const handler = vi.fn(async () => {
      if (fail) throw new Error("gave up here\nwith detail");
    });
    const queue = await start({ "history.compact": handler });
    await queue.enqueue({ name: "history.compact", payload: { threadId: "private-thread" }, maxAttempts: 1 });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    await queue.journalFlushed();
    const dead = await deadJobs(sql);
    expect(dead.counts).toEqual([{ name: "history.compact", count: 1 }]);
    expect(dead.latest[0]).toMatchObject({ name: "history.compact", attempts: 1, error: "gave up here" });
    expect(JSON.stringify(dead)).not.toContain("private-thread");

    fail = false;
    const [once, twice] = await Promise.all([replayDeadJobs(sql, queue), replayDeadJobs(sql, queue)]);
    expect(once + twice).toBe(1);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
    await queue.journalFlushed();
    expect((await deadJobs(sql)).counts).toEqual([]);
    expect(await queuedJobs(sql)).toEqual([]);
    await queue.close();
  });

  it("forgets dead jobs after a week", async () => {
    const queue = await start({ "history.compact": async () => Promise.reject(new Error("x")) });
    await queue.enqueue({ name: "history.compact", payload: { threadId: "t" }, maxAttempts: 1 });
    await vi.waitFor(async () => expect((await deadJobs(sql)).counts).toHaveLength(1));
    await pruneDeadJobs(sql, new Date(Date.now() + 6 * 86_400_000));
    expect((await deadJobs(sql)).counts).toHaveLength(1);
    await pruneDeadJobs(sql, new Date(Date.now() + 8 * 86_400_000));
    expect((await deadJobs(sql)).counts).toHaveLength(0);
    await queue.close();
  });

  it("a replaced job leaves only its newest copy behind", async () => {
    const queue = await start({});
    const later = (ms: number) => new Date(Date.now() + ms);
    await queue.enqueue({ name: "computer.sleep", payload: { computerId: "old" }, availableAt: later(60_000), replaceKey: "computer.sleep:c" });
    await queue.enqueue({ name: "computer.sleep", payload: { computerId: "new" }, availableAt: later(90_000), replaceKey: "computer.sleep:c" });
    await queue.close();
    const rows = await queuedJobs(sql);
    expect(rows).toHaveLength(1);
    expect(unwrapJobPayload(rows[0]!.payload).payload).toEqual({ computerId: "new" });
  });
});
