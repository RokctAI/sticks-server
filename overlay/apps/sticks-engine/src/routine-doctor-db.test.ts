import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import type { Report } from "./reliability.js";
import { recordSkip } from "./routine-busy-skip.js";
import { BUSY_DAYS, checkRoutines, checkRoutinesIfDue, latestCheck } from "./routine-doctor.js";

// Queue item 89, the part routine-doctor.test.ts could not check: on a real Postgres, with the engine's own tables,
// the daily check reads every routine, finds the broken and late ones, leaves out a healthy routine and the routines of
// an archived Stick, writes what it found, and the reliability report shows it.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0089";
const HOUR = 60 * 60_000;

describe("daily routine check on a real database (queue item 89)", () => {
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

  const routine = (name: string, data: Record<string, unknown>, stick = botId) =>
    prisma.routine.create({
      data: { spaceId, botId: stick, userId, threadId, name, prompt: "Check the inbox.", crons: ["0 * * * *"], active: true, ...data },
    });

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-doctor-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-doctor-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `doctor-${Date.now()}@sticks.test`, password: "test-password-123", name: "Doctor tester" }),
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

  it("finds the broken and late routines, leaves the healthy and archived ones, and the report shows them", async () => {
    const now = new Date();
    const healthy = await routine("Healthy", { nextRunAt: new Date(now.getTime() + HOUR), lastRunAt: new Date(now.getTime() - HOUR) });
    const late = await routine("Late", { nextRunAt: new Date(now.getTime() - 3 * HOUR) });
    const untriggered = await routine("Nothing starts it", { crons: [], nextRunAt: null });
    const watch = await routine("Watch on a removed server", {
      crons: [],
      watch: { kind: "mcp", mcpEvent: { serverId: "removed-server", name: "issue.created", arguments: {} }, everyMinutes: 15 },
      nextRunAt: new Date(now.getTime() + HOUR),
    });
    const failing = await routine("Failing", { nextRunAt: new Date(now.getTime() + HOUR) });
    for (let i = 0; i < 3; i++) {
      const task = await prisma.task.create({ data: { spaceId, userId, botId, threadId, prompt: "Routine run.", status: "failed" } });
      await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId,
          threadId,
          taskId: task.id,
          routineId: failing.id,
          status: "failed",
          trigger: "routine",
          error: "Model call failed",
          createdAt: new Date(now.getTime() - (i + 1) * HOUR),
        },
      });
    }
    const archived = await rpc<{ id: string }>("bots/create", { name: "Old", title: "Old", description: "", instructions: "" });
    const parked = await routine("Archived Stick's", { nextRunAt: new Date(now.getTime() - 3 * HOUR) }, archived.id);
    await prisma.bot.update({ where: { id: archived.id }, data: { archivedAt: now } });

    const check = await checkRoutines(handles.sql, now);
    const kindOf = (id: string) => check.problems.find((p) => p.routine === id)?.kind;
    expect(kindOf(healthy.id)).toBeUndefined();
    expect(kindOf(late.id)).toBe("late");
    expect(kindOf(untriggered.id)).toBe("no_trigger");
    expect(kindOf(watch.id)).toBe("tool_gone");
    expect(kindOf(failing.id)).toBe("failing");
    expect(kindOf(parked.id)).toBeUndefined();
    expect(check.routines).toBeGreaterThanOrEqual(5);

    // Written once a day: a second look the same day does nothing.
    expect(await checkRoutinesIfDue(handles.sql, new Date(now.getTime() + HOUR))).toBeUndefined();
    expect((await latestCheck(handles.sql))?.checkedAt).toBe(now.toISOString());

    const res = await handles.app.request("/internal/reliability?days=2", { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    expect(res.status).toBe(200);
    const report = (await res.json()) as Report;
    expect(report.routines?.problems.map((p) => p.routine)).toEqual(expect.arrayContaining([late.id, untriggered.id, watch.id, failing.id]));
    expect(report.routines?.byKind.late).toBeGreaterThanOrEqual(1);
    const today = report.days.find((d) => d.day === now.toISOString().slice(0, 10));
    expect(today?.routineProblems).toBe(check.problems.length);
    // No routine name or prompt leaves the engine.
    expect(JSON.stringify(report)).not.toContain("Check the inbox.");
    expect(JSON.stringify(report)).not.toContain("Nothing starts it");

    const refused = await handles.app.request("/internal/reliability");
    expect(refused.status).toBe(401);
  }, 120_000);

  it("names a routine whose Stick is busy at every tick, and the report counts it (queue item 122)", async () => {
    const now = new Date();
    const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * HOUR);
    const skip = (id: string, hoursAgo: number) =>
      recordSkip(handles.sql, { routine: id, stick: botId, due: at(hoursAgo).toISOString(), busy_run: "run", busy_trigger: "chat" });
    const next = new Date(now.getTime() + HOUR);
    // Skipped twice, last ran before the first skip: it never gets through.
    const starved = await routine("Starved watch", { nextRunAt: next, lastRunAt: at(5) });
    await skip(starved.id, 3);
    await skip(starved.id, 2);
    // Skipped twice but ran in between: the skip did its job.
    const recovered = await routine("Recovered watch", { nextRunAt: next, lastRunAt: at(1) });
    await skip(recovered.id, 3);
    await skip(recovered.id, 2);
    // Skipped once only.
    const once = await routine("Skipped once", { nextRunAt: next, lastRunAt: at(5) });
    await skip(once.id, 2);
    // Skipped twice, but before the days the check looks at.
    const old = await routine("Skipped long ago", { nextRunAt: next, lastRunAt: at(24 * (BUSY_DAYS + 3)) });
    await skip(old.id, 24 * (BUSY_DAYS + 2));
    await skip(old.id, 24 * (BUSY_DAYS + 2) - 1);

    const check = await checkRoutines(handles.sql, now);
    const problem = (id: string) => check.problems.find((p) => p.routine === id);
    expect(problem(starved.id)).toMatchObject({ kind: "always_busy", stick: botId, since: at(3).toISOString() });
    expect(problem(recovered.id)).toBeUndefined();
    expect(problem(once.id)).toBeUndefined();
    expect(problem(old.id)).toBeUndefined();

    const res = await handles.app.request("/internal/reliability?days=2", { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    const report = (await res.json()) as Report;
    expect(report.routines?.byKind.always_busy).toBe(1);
    expect(report.routines?.meanings.always_busy).toContain("busy at every tick");
    // The check and the report's skips agree on which routine never runs.
    expect(report.skips.find((s) => s.stick === botId)?.notRun).toEqual([starved.id]);
  }, 120_000);
});
