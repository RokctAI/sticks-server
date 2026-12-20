import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STICKS_CREDITS_OUT_ERROR } from "../../../packages/core/src/runs/run-error.ts";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { CheckedBeforeDone } from "./checked-before-done.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { type HarnessEvent, recordHarnessEvent } from "./harness.js";
import type { Report } from "./reliability.js";

// Queue item 95, the part reliability.test.ts could not check: on a real Postgres, with the engine's own runs table,
// GET /internal/reliability puts a run that failed because the model account ran out of credit on the account line,
// a run the business's own credits refused beside it, and leaves both out of the failed share and the reasons.
// Queue item 102: a run that ended with a change no check followed (checked-before-done.ts writes unchecked_end) is
// counted per day and per Stick, with its share of the runs that ended and the tools that made the change.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0095";
const HOUR = 60 * 60_000;

describe("out-of-credit runs on a real database (queue item 95)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let cookie = "";
  let ids = { userId: "", spaceId: "", botId: "", threadId: "" };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-credit-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-credit-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `credit-${Date.now()}@sticks.test`, password: "test-password-123", name: "Credit tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
    const res = await handles.app.request("/rpc/bots/create", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ json: { name: "Books", title: "Books", description: "", instructions: "" } }),
    });
    const bot = ((await res.json()) as { json: { id: string } }).json;
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: bot.id }, orderBy: { createdAt: "asc" } });
    ids = { botId: bot.id, threadId: thread.id, userId: thread.userId, spaceId: thread.spaceId };
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const run = async (status: "completed" | "failed", error: string | null, createdAt: Date) => {
    const task = await prisma.task.create({ data: { ...ids, prompt: "Post the day's invoices.", status } });
    return prisma.run.create({ data: { ...ids, taskId: task.id, status, trigger: "user", error, createdAt } });
  };

  it("counts out-of-credit runs on the account line and leaves them out of the failed share", async () => {
    const now = new Date();
    const before = (await (
      await handles.app.request("/internal/reliability?days=2", { headers: { authorization: `Bearer ${ENGINE_SECRET}` } })
    ).json()) as Report;
    const at = (hours: number) => new Date(now.getTime() - hours * HOUR);
    const older = await run("failed", "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.", at(3));
    const newer = await run("failed", '400 {"type":"error","error":{"message":"Your credit balance is too low"}}', at(2));
    await run("failed", STICKS_CREDITS_OUT_ERROR, at(2));
    await run("failed", "Model call failed\nat step 3", at(1));
    await run("completed", null, at(1));

    const res = await handles.app.request("/internal/reliability?days=2", { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    expect(res.status).toBe(200);
    const report = (await res.json()) as Report;
    expect(report.total.failed - before.total.failed).toBe(4);
    expect(report.total.outOfCredit - before.total.outOfCredit).toBe(2);
    expect(report.total.creditsRefused - before.total.creditsRefused).toBe(1);
    expect(report.account.outOfCredit).toBe(report.total.outOfCredit);
    // Newest first, ids and times only.
    expect(report.account.runs.slice(0, 2)).toEqual([
      { id: newer.id, at: newer.createdAt.toISOString() },
      { id: older.id, at: older.createdAt.toISOString() },
    ]);
    expect(report.account.lastOutOfCredit).toBe(newer.createdAt.toISOString());
    // The only engine failure is the model call; the account ones are not among the reasons.
    expect(report.reasons.map((r) => r.reason)).toContain("Model call failed");
    expect(report.reasons.some((r) => /credit/i.test(r.reason))).toBe(false);
    // Engine share: (failed - account + stuck) over (ended - account).
    const engineFailed = report.total.failed - report.total.outOfCredit - report.total.creditsRefused + report.total.stuckCancelled;
    const ended = report.total.completed + report.total.failed + report.total.stuckCancelled;
    const accountRuns = report.total.outOfCredit + report.total.creditsRefused;
    expect(report.total.failedShare).toBeCloseTo(engineFailed / (ended - accountRuns), 3);
    expect(JSON.stringify(report)).not.toContain("Post the day's invoices.");
  });

  it("counts runs that ended with a change no check followed, per day and per Stick (queue item 102)", async () => {
    const get = async () =>
      (await (
        await handles.app.request("/internal/reliability?days=2", { headers: { authorization: `Bearer ${ENGINE_SECRET}` } })
      ).json()) as Report;
    const before = await get();
    // A Stick with no unchecked end is left out of the list, so its ended runs are counted here.
    const hadUnchecked = before.unchecked.find((s) => s.stick === ids.botId)?.unchecked ?? 0;
    const writes: Promise<void>[] = [];
    const checked = new CheckedBeforeDone((e: HarnessEvent) => {
      const write = recordHarnessEvent(handles.sql, e);
      writes.push(write);
      return write;
    });
    const now = new Date();
    const edited = await run("completed", null, now);
    const readBack = await run("completed", null, now);
    await run("completed", null, now);
    // One run changes a file and stops; one changes and reads it back; the third does neither.
    checked.steer({ runId: edited.id, calls: [{ name: "write_file", args: { path: "a.txt" }, failed: false }] });
    checked.steer({
      runId: readBack.id,
      calls: [
        { name: "write_file", args: { path: "b.txt" }, failed: false },
        { name: "read_file", args: { path: "b.txt" }, failed: false },
      ],
    });
    for (const r of [edited, readBack]) checked.finished({ runId: r.id, botId: ids.botId, threadId: ids.threadId, outcome: "completed" });
    await Promise.all(writes);
    expect(writes).toHaveLength(1);

    const report = await get();
    const mine = report.unchecked.find((s) => s.stick === ids.botId);
    const endedRuns = await prisma.run.count({
      where: { botId: ids.botId, status: { in: ["completed", "failed", "cancelled"] }, createdAt: { gte: new Date(now.getTime() - 2 * 24 * HOUR) } },
    });
    expect(mine?.runs).toBe(endedRuns);
    expect(mine?.unchecked).toBe(hadUnchecked + 1);
    expect(mine?.share).toBeCloseTo((hadUnchecked + 1) / endedRuns, 3);
    expect(report.total.uncheckedEnds).toBe(before.total.uncheckedEnds + 1);
    const ended = report.total.completed + report.total.failed + report.total.stuckCancelled;
    expect(report.total.uncheckedShare).toBeCloseTo(report.total.uncheckedEnds / ended, 3);
    expect(report.days.find((d) => d.day === now.toISOString().slice(0, 10))?.uncheckedEnds).toBeGreaterThanOrEqual(1);
    expect(report.uncheckedTools).toContainEqual({ tool: "write_file", count: 1 });
    // The same run's event twice still counts the run once.
    await recordHarnessEvent(handles.sql, { kind: "unchecked_end", stick: ids.botId, run: edited.id, tool: "write_file" });
    expect((await get()).total.uncheckedEnds).toBe(report.total.uncheckedEnds);
  });
});
