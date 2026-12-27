import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import { createThreadMessage, type PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { SENIOR_CHIEF_ROLE, SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { rateReply } from "./reply-feedback.js";
import { ensureV2Looks, REVIEW_DAYS, sendsBack, type StickLook, V2_JOBS } from "./stick-v2.js";
import { markWrong } from "./wrong-marks.js";

// Ray 2026-12-25: every Stick starts as v1, earns v2 with finished jobs that weren't sent back and keeps it; a chief of
// staff is always v2. On a real Postgres, with the board's own calls and messages stored the way upstream stores them.
const ORIGIN = "http://127.0.0.1:5173";
const DAY = 24 * 3600_000;

describe("a Stick earns its v2 look", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let cookie = "";
  let made = 0;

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
  const signUp = async (name: string) => {
    const res = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `${name}-${Date.now()}@sticks.test`, password: "test-password-123", name }),
    });
    expect(res.status).toBeLessThan(400);
    return sessionCookieHeader(res);
  };
  const looks = async (as = cookie) => {
    const res = await handles.app.request("/internal/stick-looks", { headers: { cookie: as } });
    expect(res.status).toBe(200);
    return (await res.json()) as { needed: number; sticks: StickLook[] };
  };
  const look = async (id: string) => (await looks()).sticks.find((s) => s.id === id)!;
  /** The app says that the whole change has played. */
  const seen = async (id: unknown, as = cookie) => {
    const res = await handles.app.request("/internal/stick-looks/seen", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: as, origin: ORIGIN },
      body: JSON.stringify({ id }),
    });
    return { status: res.status, ...((await res.json()) as { v2?: boolean }) };
  };
  const newStick = async (description = "Sales") => (await rpc<{ id: string }>("bots/create", { name: `Stick ${(made += 1)}`, title: "", description, instructions: "" })).id;

  /** `n` jobs on the board, finished by moving them as the app does. */
  const boardJobs = async (botId: string, n: number, status = "done") => {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const t = await rpc<{ id: string }>("tickets/create", { title: `Job ${i}`, assigneeBotId: botId });
      await rpc("tickets/move", { id: t.id, status });
      ids.push(t.id);
    }
    return ids;
  };
  /** A finished run of the Stick with its reply; `tools` says whether the reply used any. */
  const run = async (botId: string, o: { trigger?: string; tools?: boolean; status?: string; daysAgo?: number } = {}) => {
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId } });
    const at = new Date(Date.now() - (o.daysAgo ?? 0) * DAY - 60_000);
    const ids = { spaceId: thread.spaceId, userId: thread.userId, botId, threadId: thread.id };
    const task = await prisma.task.create({ data: { ...ids, prompt: "A job.", status: "completed" } });
    const row = await prisma.run.create({
      data: { ...ids, taskId: task.id, trigger: o.trigger ?? "user", status: "running", startedAt: new Date(at.getTime() - 30_000) },
    });
    const blocks = [...(o.tools === false ? [] : [{ kind: "steps", steps: [{ label: "Looked it up" }] }]), { kind: "text", text: "Done." }];
    await createThreadMessage(prisma, { threadId: thread.id, role: "bot", botId, runId: row.id, blocks: blocks as never });
    await prisma.run.update({ where: { id: row.id }, data: { status: o.status ?? "completed", completedAt: at } });
    const seq = await prisma.event.count({ where: { threadId: thread.id } });
    const event = await prisma.event.create({ data: { spaceId: thread.spaceId, threadId: thread.id, botId, seq: seq + 1000, type: "message", payload: {}, runId: row.id } });
    return { runId: row.id, messageId: event.id };
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-v2-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), "engine-secret-for-tests-" + "v2");
    dataDir = await mkdtemp(join(tmpdir(), "sticks-v2-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    cookie = await signUp("ray");
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("only a finished job that is opened again is sent back", () => {
    expect([sendsBack("review", "doing"), sendsBack("done", "todo"), sendsBack("closed", "doing")]).toEqual([true, true, true]);
    expect([sendsBack("review", "done"), sendsBack("doing", "todo"), sendsBack("blocked", "doing"), sendsBack("review", "blocked")]).toEqual([false, false, false, false]);
  });

  it("past jobs count, one short stays v1, and v2 stays when jobs are sent back afterwards", async () => {
    const id = await newStick();
    const jobs = await boardJobs(id, V2_JOBS - 1);
    expect(await ensureV2Looks(handles.sql)).not.toContain(id);
    expect(await look(id)).toEqual({ id, v2: false, jobs: V2_JOBS - 1, ready: false, play: false });
    jobs.push(...(await boardJobs(id, 1)));
    expect(await ensureV2Looks(handles.sql)).toEqual([id]);
    expect(await look(id)).toEqual({ id, v2: false, jobs: V2_JOBS, ready: true, play: true });
    await rpc("tickets/move", { id: jobs[0], status: "doing" });
    await rpc("tickets/move", { id: jobs[1], status: "todo" });
    expect(await ensureV2Looks(handles.sql)).toEqual([]);
    expect(await look(id)).toEqual({ id, v2: false, jobs: V2_JOBS - 2, ready: true, play: true });
    expect(await seen(id)).toEqual({ status: 200, v2: true });
    expect(await look(id)).toEqual({ id, v2: true, jobs: V2_JOBS - 2, ready: false, play: false });
    // Another device that played it too, and the next count, change nothing.
    const [before] = (await handles.sql(`SELECT seen_at FROM sticks_v2_looks WHERE bot_id = $1`, [id])) as Array<{ seen_at: Date }>;
    expect(await seen(id)).toEqual({ status: 200, v2: true });
    expect(await ensureV2Looks(handles.sql)).toEqual([]);
    expect(await handles.sql(`SELECT seen_at FROM sticks_v2_looks WHERE bot_id = $1`, [id])).toEqual([before]);
  }, 60_000);

  it("only a ready Stick can change, and the one that was ready first comes first", async () => {
    const [young, first, second] = [await newStick(), await newStick(), await newStick()];
    expect(await seen(young)).toEqual({ status: 200, v2: false });
    expect((await look(young)).v2).toBe(false);
    await handles.sql(`INSERT INTO sticks_v2_looks (bot_id, at) VALUES ($1, now()), ($2, now() - interval '1 hour')`, [second, first]);
    expect((await looks()).sticks.filter((s) => s.play).map((s) => s.id)).toEqual([first, second]);
    expect((await seen(undefined)).status).toBe(400);
    expect((await seen(first, "")).status).toBe(401);
    expect(await seen(first, await signUp("stranger"))).toEqual({ status: 200, v2: false });
    expect((await look(first)).ready).toBe(true);
    // Made chief of staff while it waited: v2 at once, nothing to show.
    await handles.sql(`UPDATE bots SET description = 'Chief of Staff · Cashier' WHERE id = $1`, [second]);
    expect(await look(second)).toMatchObject({ v2: true, ready: false, play: false });
    expect(await ensureV2Looks(handles.sql)).toContain(second);
  });

  it("in a business with more people the change is the owner's to see, and then everybody sees v2", async () => {
    const id = await newStick();
    await handles.sql(`INSERT INTO sticks_v2_looks (bot_id) VALUES ($1)`, [id]);
    const other = await signUp("colleague");
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id } });
    const { userId } = ((await handles.sql(`SELECT u.id AS "userId" FROM "user" u WHERE u.name = 'colleague'`, [])) as Array<{ userId: string }>)[0]!;
    const { organizationId } = ((await handles.sql(`SELECT "organizationId" FROM spaces WHERE id = $1`, [bot.spaceId])) as Array<{ organizationId: string }>)[0]!;
    await handles.sql(`INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ('m-colleague', $1, $2, 'member', now())`, [organizationId, userId]);
    await handles.sql(`INSERT INTO space_members (id, "spaceId", "organizationId", "userId", role, "createdAt") VALUES ('sm-colleague', $1, $2, $3, 'member', now()) ON CONFLICT ("spaceId", "userId") DO UPDATE SET role = 'member'`, [bot.spaceId, organizationId, userId]);
    const theirs = async () => (await looks(other)).sticks.find((s) => s.id === id);
    expect(await theirs()).toMatchObject({ v2: false, ready: true, play: false });
    expect(await seen(id, other)).toEqual({ status: 200, v2: false });
    expect((await look(id)).play).toBe(true);
    expect((await seen(id)).v2).toBe(true);
    expect(await theirs()).toMatchObject({ v2: true, ready: false, play: false });
  });

  it("a job sent back from For your review doesn't count, also once it is done", async () => {
    const id = await newStick();
    const [sent, waits, old] = await boardJobs(id, 3, "review");
    await rpc("tickets/move", { id: sent, status: "doing" });
    await rpc("tickets/move", { id: sent, status: "done" });
    await handles.sql(`UPDATE tickets SET "updatedAt" = $2 WHERE id = $1`, [old, new Date(Date.now() - (REVIEW_DAYS + 1) * DAY)]);
    await ensureV2Looks(handles.sql);
    expect((await look(id)).jobs).toBe(1); // the one that waited a week, not the one that still waits
    await rpc("tickets/move", { id: waits, status: "done" });
    await ensureV2Looks(handles.sql);
    expect((await look(id)).jobs).toBe(2);
  });

  it("a chat counts when the Stick did real work and finished it, and once with the board job it made", async () => {
    const id = await newStick();
    await run(id);
    await run(id, { tools: false }); // "thanks", "you're welcome"
    await run(id, { status: "failed" });
    await run(id, { trigger: "follow_up" });
    await ensureV2Looks(handles.sql);
    expect((await look(id)).jobs).toBe(1);
    const again = await run(id, { daysAgo: 2 });
    const [job] = await boardJobs(id, 1);
    const { completedAt } = await prisma.run.findUniqueOrThrow({ where: { id: again.runId } });
    await handles.sql(`UPDATE tickets SET "createdAt" = $2, "completedAt" = $2 WHERE id = $1`, [job, new Date(completedAt!.getTime() - 1000)]);
    await ensureV2Looks(handles.sql);
    expect((await look(id)).jobs).toBe(2);
  });

  it("putting an own answer right is no job (Ray 2026-12-27: a Stick isn't rewarded for a correction)", async () => {
    const id = await newStick();
    const answered = await run(id);
    const again = await run(id);
    const { threadId } = await prisma.run.findUniqueOrThrow({ where: { id: again.runId } });
    await handles.sql(
      `INSERT INTO sticks_message_edits (message_id, thread_id, bot_id, original_blocks, what_changed, edited_at)
       SELECT $1, $2, $3, '[]', 'the total', ("completedAt" AT TIME ZONE 'UTC') - interval '1 second' FROM runs WHERE id = $4`,
      [answered.messageId, threadId, id, again.runId],
    );
    // Both runs of this test end at the same moment; the first one is an hour older.
    await handles.sql(`UPDATE runs SET "startedAt" = "startedAt" - interval '1 hour', "completedAt" = "completedAt" - interval '1 hour' WHERE id = $1`, [answered.runId]);
    await ensureV2Looks(handles.sql);
    expect(await handles.sql(`SELECT run_id FROM sticks_v2_jobs WHERE bot_id = $1`, [id])).toEqual([{ run_id: answered.runId }]);
  });

  it("timed work counts once a day", async () => {
    const id = await newStick();
    for (const daysAgo of [3, 3, 3, 5, 6]) await run(id, { trigger: "routine", daysAgo });
    await ensureV2Looks(handles.sql);
    await ensureV2Looks(handles.sql);
    expect((await look(id)).jobs).toBe(3);
  });

  it("a thumbs-down or 'That was wrong' takes the job off, a thumbs-up afterwards brings it back", async () => {
    const id = await newStick();
    const [a, b] = [await run(id), await run(id)];
    await rateReply(handles.sql, { message_id: a.messageId, vote: -1 });
    await markWrong(handles.sql, b.messageId);
    await ensureV2Looks(handles.sql);
    expect((await look(id)).jobs).toBe(0);
    await rateReply(handles.sql, { message_id: a.messageId, vote: 1 });
    await ensureV2Looks(handles.sql);
    expect((await look(id)).jobs).toBe(1);
  });

  it("a deleted job and a cleared chat take nothing away", async () => {
    const id = await newStick();
    const [job] = await boardJobs(id, 1);
    const { runId } = await run(id);
    await handles.sql(`UPDATE tickets SET "createdAt" = $2, "completedAt" = $2 WHERE id = $1`, [job, new Date(Date.now() - 5 * DAY)]);
    await ensureV2Looks(handles.sql);
    await handles.sql(`DELETE FROM tickets WHERE id = $1`, [job]);
    await handles.sql(`DELETE FROM runs WHERE id = $1`, [runId]);
    await ensureV2Looks(handles.sql);
    expect((await look(id)).jobs).toBe(2);
  });

  it("a chief of staff is v2 from its first moment, the senior one too, and one that a Stick made is not", async () => {
    const chief = await newStick("Chief of Staff · Cashier");
    const senior = await newStick(SENIOR_CHIEF_ROLE);
    await handles.sql(`UPDATE bots SET "spawnKey" = $2 WHERE id = $1`, [senior, SENIOR_CHIEF_SPAWN_KEY]);
    const byStick = await newStick("Chief of Staff");
    await handles.sql(`UPDATE bots SET "parentBotId" = $2 WHERE id = $1`, [byStick, chief]);
    const before = await Promise.all([chief, senior, byStick].map(look));
    expect(before.map((s) => s.v2)).toEqual([true, true, false]);
    expect((await ensureV2Looks(handles.sql)).sort()).toEqual([chief, senior].sort());
    // Its look is its own: another role later changes nothing.
    await handles.sql(`UPDATE bots SET description = 'Sales' WHERE id = $1`, [chief]);
    expect(await look(chief)).toMatchObject({ v2: true, ready: false, play: false });
  });

  it("somebody else sees none of these Sticks, and somebody signed out nothing", async () => {
    const mine = new Set((await looks()).sticks.map((s) => s.id));
    const theirs = await looks(await signUp("someone-else"));
    expect(theirs.needed).toBe(V2_JOBS);
    expect(theirs.sticks.filter((s) => mine.has(s.id))).toEqual([]);
    expect((await handles.app.request("/internal/stick-looks")).status).toBe(401);
  });
});
