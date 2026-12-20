import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routineGates } from "../../../packages/adapters/src/runs/assembly/run-routines.ts";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { reliabilityReport } from "./reliability.js";
import { busyRun } from "./routine-busy-skip.js";

// Queue item 87, the part routine-busy-skip.test.ts could not check: on a real Postgres, with the engine's own tables
// and login, the engine's routine gates skip an hourly routine's tick while its Stick is in a long run, and let it
// run once the Stick is free. A daily routine still waits for the Stick instead of being skipped. Each skip is counted
// in the reliability report, per day and per Stick (queue item 101).
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0087";
const HOUR = 60 * 60_000;

describe("skip a routine tick while its Stick is busy, on a real database (queue item 87)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let cookie = "";
  let userId = "";
  let spaceId = "";
  let botId = "";
  let threadId = "";

  const rpc = async <T>(procedure: string, json: unknown): Promise<T> => {
    const res = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ json }),
    });
    const parsed = (await res.json()) as { json?: T; error?: { message?: string } };
    if (res.status >= 400 || parsed.error) throw new Error(`${procedure} ${res.status}: ${parsed.error?.message ?? ""}`);
    return parsed.json as T;
  };

  /** Every routine gate the engine set up, asked the way upstream's wakeRoutine asks them. */
  const gatesAllow = async (routineId: string, due: Date) => {
    for (const gate of routineGates) if (!(await gate({ id: routineId, botId, spaceId }, due))) return false;
    return true;
  };

  const routine = (name: string, lastRunAt: Date, due: Date) =>
    prisma.routine.create({
      data: { spaceId, botId, userId, threadId, name, prompt: "Check the inbox.", crons: ["0 * * * *"], active: true, lastRunAt, nextRunAt: due },
    });

  /** A long chat run of the Stick, still working, that started `minutes` before the tick is due. */
  const longRun = async (due: Date, minutes: number) => {
    const task = await prisma.task.create({ data: { spaceId, userId, botId, threadId, prompt: "A long job.", status: "running" } });
    return prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId,
        taskId: task.id,
        status: "running",
        trigger: "user",
        createdAt: new Date(due.getTime() - minutes * 60_000),
        startedAt: new Date(due.getTime() - minutes * 60_000),
      },
    });
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-busy-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-busy-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `busy-${Date.now()}@sticks.test`, password: "test-password-123", name: "Busy tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
    const bot = await rpc<{ id: string }>("bots/create", { name: "Inbox", title: "Inbox", description: "", instructions: "" });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: bot.id }, orderBy: { createdAt: "asc" } });
    [botId, threadId, userId, spaceId] = [bot.id, thread.id, thread.userId, thread.spaceId];
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("skips an hourly routine's tick while the Stick is busy, and lets it run once the Stick is free", async () => {
    const due = new Date(Date.now() - 1000);
    const hourly = await routine("Inbox check", new Date(due.getTime() - HOUR), due);
    expect(await gatesAllow(hourly.id, due)).toBe(true);

    const run = await longRun(due, 40);
    expect((await busyRun(handles.sql, botId, due))?.id).toBe(run.id);
    expect(await gatesAllow(hourly.id, due)).toBe(false);

    await prisma.run.update({ where: { id: run.id }, data: { status: "completed", completedAt: new Date() } });
    expect(await busyRun(handles.sql, botId, due)).toBeUndefined();
    expect(await gatesAllow(hourly.id, due)).toBe(true);
  });

  it("counts each skipped tick in the reliability report, per day and per Stick, and lists a routine that never ran since (queue item 101)", async () => {
    const due = new Date(Date.now() - 1000);
    const watch = await routine("Price watch", new Date(due.getTime() - HOUR), due);
    const run = await longRun(due, 40);
    const before = await reliabilityReport(handles.sql, 1);
    const had = before.skips.find((s) => s.stick === botId)?.skips ?? 0;
    expect(await gatesAllow(watch.id, due)).toBe(false);
    expect(await gatesAllow(watch.id, new Date(due.getTime() + 1))).toBe(false);
    const report = await reliabilityReport(handles.sql, 1);
    const mine = report.skips.find((s) => s.stick === botId);
    expect(mine?.skips).toBe(had + 2);
    expect(mine?.notRun).toContain(watch.id);
    expect(report.total.routineSkips).toBe(before.total.routineSkips + 2);
    expect(report.days.find((d) => d.day === due.toISOString().slice(0, 10))?.routineSkips).toBeGreaterThanOrEqual(2);
    // Once the routine runs again, it is no longer listed as never running.
    await prisma.routine.update({ where: { id: watch.id }, data: { lastRunAt: new Date() } });
    expect((await reliabilityReport(handles.sql, 1)).skips.find((s) => s.stick === botId)?.notRun).not.toContain(watch.id);
    await prisma.run.update({ where: { id: run.id }, data: { status: "completed", completedAt: new Date() } });
  });

  it("lets a daily routine wait for the busy Stick instead of skipping it", async () => {
    const due = new Date(Date.now() - 1000);
    const daily = await routine("Morning check", new Date(due.getTime() - 24 * HOUR), due);
    const run = await longRun(due, 40);
    expect(await gatesAllow(daily.id, due)).toBe(true);
    await prisma.run.update({ where: { id: run.id }, data: { status: "completed", completedAt: new Date() } });
  });

  it("is not held back by a run that began together with the tick, or by a question waiting on a person", async () => {
    const due = new Date(Date.now() - 1000);
    const hourly = await routine("Calendar check", new Date(due.getTime() - HOUR), due);
    const together = await longRun(due, 0);
    expect(await gatesAllow(hourly.id, due)).toBe(true);
    await prisma.run.update({ where: { id: together.id }, data: { status: "completed", completedAt: new Date() } });
    const asking = await longRun(due, 40);
    await prisma.run.update({ where: { id: asking.id }, data: { status: "waiting_input" } });
    expect(await gatesAllow(hourly.id, due)).toBe(true);
  });
});
