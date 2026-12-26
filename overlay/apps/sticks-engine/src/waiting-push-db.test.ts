import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import { runContinueJob } from "../../../packages/adapter-kit/src/index.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";

// Agent queue item 826, on the whole engine with a real Postgres. A Stick with open work is asked to carry on a minute
// after its turn ended. What a person wrote in that minute joined the waiting turn, and stayed without an answer until
// the minute was over. Now it goes first: it gets a turn at once, the waiting one is taken back (patch 0121), and the
// open work is looked at again when the person's turn ends.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0826";

describe("a message in the minute before a Stick carries on by itself (queue item 826)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let cookie = "";

  const rpc = async <T>(procedure: string, json: unknown): Promise<T> => {
    const res = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ json }),
    });
    expect(res.status).toBeLessThan(400);
    return ((await res.json()) as { json: T }).json;
  };

  const until = async <T>(what: string, look: () => Promise<T | null | undefined | false>, seconds = 60): Promise<T> => {
    for (let i = 0; i < seconds * 10; i++) {
      const got = await look();
      if (got) return got;
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error(`waited too long for ${what}`);
  };

  const runsOf = (botId: string) => prisma.run.findMany({ where: { botId }, orderBy: { createdAt: "asc" }, select: { id: true, trigger: true, status: true, wakeAt: true } });
  const told = async (botId: string) => (await runsOf(botId)).map((r) => `${r.trigger} ${r.status}`);
  const waiting = async (botId: string) => (await runsOf(botId)).find((r) => r.trigger === "follow_up" && r.status === "queued");
  const pushed = (botId: string) => until("the Stick to be asked to carry on", () => waiting(botId), 20);
  const answered = (botId: string, n: number) =>
    until(`message ${n} to be answered`, async () => (await prisma.run.count({ where: { botId, trigger: "user", status: "completed" } })) === n, 20);
  const counts = async (botId: string) => {
    const rows = (await handles.sql(`SELECT state FROM sticks_keep_going WHERE bot_id = $1`, [botId])) as Array<{ state: { continuesToday: number; triesOnSignature: number; push?: { runId: string } } }>;
    return rows[0]!.state;
  };

  /** A Stick with open work, asked to carry on in a minute. */
  const waitingStick = async (name: string): Promise<{ botId: string; spaceId: string; userId: string }> => {
    const botId = (await rpc<{ id: string }>("bots/create", { name, title: name, description: "", instructions: "" })).id;
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: botId } });
    await prisma.scratchpadItem.create({ data: { spaceId: bot.spaceId, botId, userId: bot.userId, title: "Send the other quotes" } });
    await rpc("threads/send", { botId, text: "Hello" });
    await answered(botId, 1);
    const push = await pushed(botId);
    expect(push.wakeAt!.getTime() - Date.now()).toBeGreaterThan(30_000);
    return { botId, spaceId: bot.spaceId, userId: bot.userId };
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-push-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-push-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `push-${Date.now()}@sticks.test`, password: "test-password-123", name: "Push tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("is answered at once, the waiting turn is taken back, and the Stick still carries on after it, with all its tries", async () => {
    const { botId } = await waitingStick("Quotes");
    const seen = new Set([(await waiting(botId))!.id]);
    for (const n of [2, 3, 4, 5]) {
      // No question: the scripted model says the message back, and a Stick whose answer ends in one waits for its owner.
      await rpc("threads/send", { botId, text: "One more thing" });
      await answered(botId, n);
      seen.add((await pushed(botId)).id);
    }
    // Each message in a turn of its own, each push but the last taken back.
    expect(seen.size).toBe(5);
    expect((await told(botId)).sort()).toEqual([...Array(4).fill("follow_up cancelled"), "follow_up queued", ...Array(5).fill("user completed")]);
    const push = (await waiting(botId))!;
    const state = await until("the push to be counted", async () => ((await counts(botId)).push?.runId === push.id ? counts(botId) : undefined), 10);
    // Four that never started are no tries: after three of those a Stick stops carrying on.
    expect([state.continuesToday, state.triesOnSignature]).toEqual([1, 1]);
    const mine = await prisma.message.findMany({ where: { thread: { botId }, role: "user" }, select: { runId: true } });
    const own = new Set((await runsOf(botId)).filter((r) => r.trigger === "user").map((r) => r.id));
    expect(mine.every((m) => own.has(m.runId!))).toBe(true);
    expect(await prisma.steeringMessage.count({ where: { botId } })).toBe(0);
  }, 180_000);

  it("a waiting turn that is due takes the message with it, as before", async () => {
    const { botId } = await waitingStick("Due");
    await handles.sql(`UPDATE runs SET "wakeAt" = "wakeAt" - interval '5 minutes' WHERE id = $1`, [(await waiting(botId))!.id]);
    await rpc("threads/send", { botId, text: "Are you there?" });
    await until("the turn that was due", async () => (await told(botId)).includes("follow_up completed"), 20);
    expect((await told(botId)).filter((r) => r.startsWith("user"))).toEqual(["user completed"]);
  }, 120_000);

  it("Stop still stops it: nothing carries on until the person writes again", async () => {
    const { botId } = await waitingStick("Stops");
    await rpc("threads/send", { botId, text: "stop" });
    await until("the waiting turn to be stopped", async () => (await told(botId)).includes("follow_up cancelled"), 20);
    await new Promise((done) => setTimeout(done, 2_000));
    expect(await told(botId)).toEqual(["user completed", "follow_up cancelled"]);
  }, 120_000);

  it("in a team chat too, for the Sticks that the message reaches", async () => {
    const one = await waitingStick("Thandi");
    const two = await waitingStick("Sipho");
    const groupId = (await rpc<{ id: string }>("groups/create", { name: "Month end", botIds: [one.botId, two.botId] })).id;
    const { id: threadId } = await prisma.thread.findFirstOrThrow({ where: { groupId } });
    const wakeAt = new Date(Date.now() + 60_000);
    const push = async (s: typeof one) => {
      const task = await prisma.task.create({ data: { spaceId: s.spaceId, botId: s.botId, threadId, userId: s.userId, prompt: "Continue", status: "queued" } });
      return (await prisma.run.create({ data: { spaceId: s.spaceId, botId: s.botId, threadId, userId: s.userId, taskId: task.id, status: "queued", trigger: "follow_up", wakeAt } })).id;
    };
    const [first, second] = [await push(one), await push(two)];
    await rpc("threads/send", { groupId, text: "Hello", mentions: [{ kind: "bot", id: one.botId }] });
    await until("the team message to be answered", () => prisma.run.findFirst({ where: { threadId, botId: one.botId, trigger: "user", status: "completed" } }), 30);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: first } })).status).toBe("cancelled");
    expect((await prisma.run.findUniqueOrThrow({ where: { id: second } })).status).toBe("queued");
  }, 180_000);

  // Agent queue item 1040 (patch 0122): before, both started five minutes after they came in.
  it("a scheduled task and another Stick's message start as soon as the busy chat is free", async () => {
    const make = async (name: string) => (await rpc<{ id: string }>("bots/create", { name, title: name, description: "", instructions: "" })).id;
    const [asks, busy] = [await make("Naledi"), await make("Lerato")];
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: busy } });
    const { id: threadId } = await prisma.thread.findFirstOrThrow({ where: { botId: busy } });
    await rpc("threads/send", { botId: busy, text: "Work for 8 seconds on the price list" });
    const long = await until("the chat to be busy", () => prisma.run.findFirst({ where: { botId: busy, trigger: "user", status: "running" } }), 20);
    await rpc("threads/send", { botId: asks, text: "message the bot named Lerato saying hello" });
    const at = { spaceId: bot.spaceId, botId: busy, threadId, userId: bot.userId };
    const routine = await prisma.routine.create({ data: { ...at, name: "Digest", prompt: "Say good morning", crons: [], inChat: true } });
    const task = await prisma.task.create({ data: { ...at, prompt: "Say good morning", status: "queued" } });
    const timed = await prisma.run.create({ data: { ...at, taskId: task.id, routineId: routine.id, trigger: "routine", status: "queued" } });
    await handles.jobs.enqueue(runContinueJob(timed.id));
    await until("the other Stick's message to come in", () => prisma.run.findFirst({ where: { botId: busy, trigger: "bot_message", status: "queued" } }), 20);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: long.id } })).status).toBe("running");
    const waited = await until(
      "both to be done",
      async () => {
        const runs = await prisma.run.findMany({ where: { botId: busy, trigger: { in: ["routine", "bot_message"] }, status: "completed" } });
        return runs.length === 2 ? runs : undefined;
      },
      40,
    );
    const free = (await prisma.run.findUniqueOrThrow({ where: { id: long.id } })).completedAt!;
    // After the chat got free, never beside it.
    for (const run of waited) expect(run.startedAt!.getTime()).toBeGreaterThanOrEqual(free.getTime());
  }, 120_000);
});
