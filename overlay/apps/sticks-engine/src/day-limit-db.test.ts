import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import { runFinishedHooks } from "../../../packages/db/src/threads/events.ts";
import { createThreadMessageInTransaction } from "../../../packages/db/src/threads/messages.ts";
import { answerRunInput } from "../../../packages/db/src/threads/thread-ask.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { dayIn } from "./day-limit.js";
import { type EngineHandles, startEngine } from "./engine.js";

// Agent queue item 754, the part the unit tests could not check: on a real Postgres, with the engine's own tables and
// hooks, a Stick with open work that has used up its day is not pushed on, its owner gets one card in its chat, and
// "Go on", pressed or typed, starts it again. Item 793: after 20 pushes in a day the same card asks, once for both limits.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0754";

describe("a Stick's day limit on a real database (queue item 754)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let spaceId = "";
  let userId = "";
  let botId = "";
  let threadId = "";
  let cookie = "";

  /** Makes a Stick with work left; the helpers below then look at that one. */
  const newStick = async (name: string) => {
    const made = await handles.app.request("/rpc/bots/create", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ json: { name, title: name, description: "", instructions: "" } }),
    });
    botId = ((await made.json()) as { json: { id: string } }).json.id;
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId }, orderBy: { createdAt: "asc" } });
    [threadId, userId, spaceId] = [thread.id, thread.userId, thread.spaceId];
    await prisma.scratchpadItem.create({ data: { spaceId, botId, userId, title: "Send the other quotes" } });
  };

  const say = (role: "user" | "bot", text: string) =>
    prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx as never, { threadId, role, blocks: [{ kind: "text", text }], ...(role === "bot" ? { botId } : { authorUserId: userId }) } as never),
    );

  /** One model call of a Stick, with its price and time. */
  const call = (costUsd: number | null, at = new Date(), bot = botId) =>
    prisma.usageRecord.create({ data: { spaceId, botId: bot, userId, provider: "p", model: "m", costUsd, createdAt: at } });

  /** The Stick finishes a run with a reply, and every hook the engine set up is told, as finalizeRun does. */
  const finishRun = async () => {
    const task = await prisma.task.create({ data: { spaceId, userId, botId, threadId, prompt: "Work on.", status: "completed" } });
    const run = await prisma.run.create({
      data: { spaceId, userId, botId, threadId, taskId: task.id, status: "completed", trigger: "user", startedAt: new Date(), completedAt: new Date() },
    });
    await say("bot", "Sent the first two.");
    // The pause of a minute between pushes is not what is looked at here.
    await handles.sql(`UPDATE sticks_keep_going SET state = jsonb_set(state, '{lastContinueAt}', '0') WHERE bot_id = $1`, [botId]);
    for (const hook of runFinishedHooks) {
      await Promise.resolve(hook({ runId: run.id, outcome: "completed", spaceId, threadId, botId })).catch(() => undefined);
    }
  };

  /** Waits until the engine is through with what it started by itself (the run after a "Go on"). */
  const quiet = async () => {
    for (let i = 0; i < 200; i++) {
      const busy = await prisma.run.count({
        where: { botId, OR: [{ status: { in: ["leased", "running"] } }, { status: "queued", OR: [{ wakeAt: null }, { wakeAt: { lte: new Date() } }] }] },
      });
      if (!busy) return;
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error("the Stick's own run did not end");
  };

  const pushes = async () =>
    (await prisma.task.findMany({ where: { botId, runs: { some: { trigger: "follow_up" } } }, orderBy: { createdAt: "asc" }, select: { prompt: true } })).map((t) => t.prompt);
  const outcome = async () => ((await handles.sql(`SELECT last_outcome FROM sticks_keep_going WHERE bot_id = $1`, [botId])) as Array<{ last_outcome: string }>)[0]?.last_outcome;
  const cards = async () => {
    const stops = (await handles.sql(`SELECT run_id FROM sticks_day_stops WHERE bot_id = $1 ORDER BY created_at`, [botId])) as Array<{ run_id: string }>;
    const runs = await Promise.all(stops.map((s) => prisma.run.findUniqueOrThrow({ where: { id: s.run_id } })));
    return Promise.all(
      runs.map(async (run) => {
        const message = await prisma.message.findFirstOrThrow({ where: { runId: run.id, role: "bot" } });
        const block = (message.blocks as Array<{ kind: string; text: string; status?: string; answer?: string }>).find((b) => b.kind === "ask")!;
        const more = (message.blocks as Array<{ kind: string; text: string }>).find((b) => b.kind === "text")?.text;
        return { runId: run.id, status: run.status, messageId: message.id, threadId: message.threadId, block, more };
      }),
    );
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-limit-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-limit-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `limit-${Date.now()}@sticks.test`, password: "test-password-123", name: "Limit tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
    await newStick("Books");
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("goes on under the limit: yesterday's calls and another Stick's do not count", async () => {
    const { start } = dayIn("Africa/Johannesburg", new Date());
    await call(50, new Date(start.getTime() - 1000));
    await call(50, new Date(), "another-stick");
    await call(4.9);
    await finishRun();
    expect(await outcome()).toBe("continue");
    expect(await pushes()).toHaveLength(1);
    expect(await cards()).toHaveLength(0);
  });

  it("at the limit it is not pushed on, and one card asks the owner in its chat", async () => {
    await call(0.2);
    await call(null);
    await finishRun();
    await finishRun();
    expect(await outcome()).toBe("day limit");
    expect(await pushes()).toHaveLength(1);
    const [card, ...more] = await cards();
    expect(more).toHaveLength(0);
    expect(card!.status).toBe("waiting_input");
    expect(card!.threadId).toBe(threadId);
    expect(card!.block.text).toBe("I've used about 510 credits today. Should I go on?");
    expect(card!.more).toBe("I've stopped for now. Still to do: Send the other quotes. If you say yes, I can use about 500 more.");
  });

  it("Go on closes the card and starts it again, and it may use the same amount from then on", async () => {
    const card = (await cards())[0]!;
    const press = (answeredByUserId: string) =>
      answerRunInput(handles.prisma, { spaceId, threadId, runId: card.runId, messageId: card.messageId, answeredByUserId, answer: "go_on" });
    await press("somebody-else");
    expect((await cards())[0]!.status).toBe("waiting_input");
    expect(await press(userId)).toBe(true);
    const closed = (await cards())[0]!;
    expect(closed.status).toBe("completed");
    expect(closed.block).toMatchObject({ status: "answered", answer: "Go on" });
    expect((await pushes()).some((p) => p.startsWith("Your owner said you may go on."))).toBe(true);
    await quiet();
    await finishRun();
    // The run that "Go on" started may have ended and pushed the Stick on itself a moment before: then this one waits.
    expect(["continue", "waiting"]).toContain(await outcome());
    expect((await pushes()).filter((p) => p.startsWith("[auto-continue")).length).toBeGreaterThanOrEqual(2);
    expect(await cards()).toHaveLength(1);
  });

  it("stops once more after that amount, and a typed go on is a yes too", async () => {
    await call(5.3);
    await finishRun();
    expect(await outcome()).toBe("day limit");
    const second = (await cards())[1]!;
    expect(second.block.text).toContain("530 more credits");
    await say("user", "What did we sell today?");
    await finishRun();
    expect(await outcome()).toBe("day limit");
    await say("user", "Go on");
    await finishRun();
    expect(await outcome()).toBe("continue");
    expect(await cards()).toHaveLength(2);
  });

  it("after 20 pushes in a day it asks on the same card, once for both limits, and Go on starts both counts again", async () => {
    await newStick("Sales");
    const { today } = dayIn("Africa/Johannesburg", new Date());
    await handles.sql(`INSERT INTO sticks_keep_going (bot_id, state) VALUES ($1, $2::jsonb)`, [
      botId,
      JSON.stringify({ day: today, continuesToday: 20, lastContinueAt: 0, lastSignature: "", triesOnSignature: 0 }),
    ]);
    await call(0.4);
    await finishRun();
    expect(await outcome()).toBe("round limit");
    expect(await pushes()).toHaveLength(0);
    const card = (await cards())[0]!;
    expect(card.status).toBe("waiting_input");
    expect(card.block.text).toBe("I've carried on by myself 20 times today. Should I go on?");
    expect(card.more).toBe("I've stopped for now, after about 40 credits. Still to do: Send the other quotes. If you say yes, I ask again after 20 more times or about 500 credits.");
    // Now past the other limit too: it stays stopped, and nobody is asked a second time.
    await call(6);
    await finishRun();
    expect(await outcome()).toBe("day limit");
    expect(await cards()).toHaveLength(1);
    expect(await answerRunInput(handles.prisma, { spaceId, threadId, runId: card.runId, messageId: card.messageId, answeredByUserId: userId, answer: "go_on" })).toBe(true);
    await quiet();
    await finishRun();
    expect(["continue", "waiting"]).toContain(await outcome());
    expect((await pushes()).some((p) => p.startsWith("[auto-continue"))).toBe(true);
    expect(await cards()).toHaveLength(1);
  });
});
