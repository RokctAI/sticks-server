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
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { MARKER } from "./keep-going.js";
import { NUMBER_GUARD_MARKER } from "./number-guard.js";

// Agent queue item 794, on the whole engine with a real Postgres: a Stick gives a job to a helper, the helper works in
// its own chat that no list shows, and brings its result back to the Stick's chat. Only the Stick is asked to carry on
// with what is still open, in its own chat. Nothing more is started where the helper worked.
// Item 809: the Stick isn't asked while its helper still works, and doesn't wait for one that asks something, hangs or
// was stopped.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0794";

describe("a helper that finishes (queue item 794)", () => {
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

  /** Every run of a Stick, in order: what started it, whether it was in a helper's own chat, and how it stands. */
  const runsOf = async (botId: string) =>
    (
      await prisma.run.findMany({
        where: { botId },
        orderBy: { createdAt: "asc" },
        select: { trigger: true, status: true, thread: { select: { helperBotId: true } } },
      })
    ).map((r) => `${r.trigger} ${r.status}${r.thread.helperBotId ? " (helper's chat)" : ""}`);

  const outcomeOf = async (botId: string) =>
    ((await handles.sql(`SELECT last_outcome FROM sticks_keep_going WHERE bot_id = $1`, [botId])) as Array<{ last_outcome: string }>)[0]?.last_outcome;

  /** A Stick with open work that hands this job to a helper, up to the point where its own turn has ended. */
  const stickAtWork = async (name: string, job: string): Promise<{ botId: string; spaceId: string; userId: string; threadId: string }> => {
    const botId = (await rpc<{ id: string }>("bots/create", { name, title: name, description: "", instructions: "" })).id;
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: botId } });
    await prisma.scratchpadItem.create({ data: { spaceId: bot.spaceId, botId, userId: bot.userId, title: "Send the other quotes" } });
    await rpc("threads/send", { botId, text: job });
    const own = await until("the Stick's own run to end", () => prisma.run.findFirst({ where: { botId, trigger: "user", status: "completed" } }));
    await until("the Stick's own run to be looked at", () => outcomeOf(botId));
    return { botId, spaceId: bot.spaceId, userId: bot.userId, threadId: own.threadId };
  };

  /** A Stick that gave a job to a helper, with work of its own that came in while the helper was busy. */
  const stickWithHelper = async (name: string): Promise<string> => {
    const botId = (await rpc<{ id: string }>("bots/create", { name, title: name, description: "", instructions: "" })).id;
    await rpc("threads/send", { botId, text: "Work for 4 seconds in the background on the price list" });
    const asked = await until("the Stick's own run to end", () => prisma.run.findFirst({ where: { botId, trigger: "user", status: "completed" } }));
    await until("the helper to start", () => prisma.run.findFirst({ where: { botId, trigger: "helper", status: { in: ["queued", "leased", "running"] } } }));
    await until("the Stick to wait for its helper", async () => (await outcomeOf(botId)) === "helper at work");
    await prisma.scratchpadItem.create({ data: { spaceId: asked.spaceId, botId, userId: asked.userId, title: "Send the other quotes" } });
    await until("the helper's result to be read", () => prisma.run.findFirst({ where: { botId, trigger: "helper_result", status: "completed" } }));
    return botId;
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-helper-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-helper-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `helper-${Date.now()}@sticks.test`, password: "test-password-123", name: "Helper tester" }),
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

  it("the Stick is asked to carry on once, in its own chat, and nothing is started in the helper's", async () => {
    const botId = await stickWithHelper("Books");
    // The push itself waits a minute, so it stays queued here.
    await until("the Stick to be pushed on", () => prisma.run.findFirst({ where: { botId, trigger: "follow_up" } }), 10).catch(() => undefined);
    expect(await runsOf(botId)).toEqual(["user completed", "helper completed (helper's chat)", "helper_result completed", "follow_up queued"]);
    // What is new in the helper's chat would show as "follow_up queued (helper's chat)", as it did before.
  }, 120_000);

  it("the Stick waits while its helper works, and is asked to carry on once the result is read (queue item 809)", async () => {
    const { botId } = await stickAtWork("Quotes", "Work for 8 seconds in the background on the price list");
    await new Promise((done) => setTimeout(done, 1_000));
    expect((await runsOf(botId)).map((r) => r.replace(/queued|leased|running/, "at work"))).toEqual(["user completed", "helper at work (helper's chat)"]);
    await until("the helper's result to be read", () => prisma.run.findFirst({ where: { botId, trigger: "helper_result", status: "completed" } }));
    await until("the Stick to be pushed on", () => prisma.run.findFirst({ where: { botId, trigger: "follow_up" } }), 10).catch(() => undefined);
    expect(await runsOf(botId)).toEqual(["user completed", "helper completed (helper's chat)", "helper_result completed", "follow_up queued"]);
    // All its tries are left for the work itself: this was the first.
    const look = async () => ((await handles.sql(`SELECT state, helper_waits FROM sticks_keep_going WHERE bot_id = $1`, [botId])) as Array<{ state: { triesOnSignature?: number }; helper_waits: object }>)[0];
    const row = await until("the push to be counted", async () => ((await look())?.state.triesOnSignature ? look() : undefined), 10);
    expect([row.state.triesOnSignature, row.helper_waits]).toEqual([1, {}]);
  }, 120_000);

  // The helper of each Stick below never ends by itself; the engine looks at the waits every minute.
  it("a push from before the helper started is taken back; a question, a hanging helper and a stop by a person end the wait", async () => {
    const job = "Keep working in the background on the price list";
    const asks = await stickAtWork("Asks", job);
    const hangs = await stickAtWork("Hangs", job);
    const stops = await stickAtWork("Stops", job);
    const works = await stickAtWork("Works", job);
    const helperOf = (s: { botId: string }) => prisma.run.findFirstOrThrow({ where: { botId: s.botId, trigger: "helper" } });

    // A push that is still in its minute when the owner's next message ends beside the helper, and one the owner asked for.
    const wakeAt = new Date(Date.now() + 3_600_000);
    const queue = async (prompt: string): Promise<string> => {
      const { botId, spaceId, userId, threadId } = works;
      const task = await prisma.task.create({ data: { spaceId, botId, threadId, userId, prompt, status: "queued" } });
      await prisma.run.create({ data: { spaceId, botId, threadId, userId, taskId: task.id, status: "queued", trigger: "follow_up", wakeAt } });
      return task.id;
    };
    const push = await queue(`${MARKER} 1/3] Continue with your open work.`);
    const goOn = await queue("The owner said to go on.");
    await handles.sql(`UPDATE sticks_keep_going SET state = '{"day":"x","continuesToday":2,"triesOnSignature":1,"lastContinueAt":5,"lastSignature":"y"}'::jsonb WHERE bot_id = $1`, [works.botId]);
    await rpc("threads/send", { botId: works.botId, text: "Thanks" });
    const state = await until("the push to be taken back and not counted", async () => {
      const rows = (await handles.sql(`SELECT state FROM sticks_keep_going WHERE bot_id = $1`, [works.botId])) as Array<{ state: { continuesToday: number; triesOnSignature: number; lastContinueAt: number } }>;
      return rows[0]?.state.lastContinueAt === 0 && rows[0].state;
    });
    expect([state.continuesToday, state.triesOnSignature]).toEqual([1, 0]);
    expect(await prisma.task.count({ where: { id: push } })).toBe(0);
    expect(await prisma.task.count({ where: { id: goOn } })).toBe(1);

    // It asked its owner something, which can take days.
    await prisma.run.updateMany({ where: { id: (await helperOf(asks)).id }, data: { status: "waiting_input", leaseOwner: null, leaseExpiresAt: null } });
    // It has been at it for longer than a helper may hold its Stick up.
    await handles.sql(`UPDATE runs SET "createdAt" = "createdAt" - interval '3 hours' WHERE id = $1`, [(await helperOf(hangs)).id]);
    // Its owner pressed Stop.
    await rpc("threads/stop", { botId: stops.botId });
    expect((await helperOf(stops)).status).toBe("cancelled");

    const pushes = (s: { botId: string }) => prisma.run.count({ where: { botId: s.botId, trigger: "follow_up" } });
    const waits = async (s: { botId: string }) => ((await handles.sql(`SELECT 1 FROM sticks_keep_going WHERE bot_id = $1 AND helper_waits <> '{}'::jsonb`, [s.botId])) as unknown[]).length;
    await until("both Sticks to be pushed on", async () => (await pushes(asks)) === 1 && (await pushes(hangs)) === 1, 90);
    await until("the stopped one to be let go", async () => (await waits(stops)) === 0, 10);
    expect(await pushes(stops)).toBe(0);
    expect([await waits(asks), await waits(hangs)]).toEqual([0, 0]);
    // This one's helper really works, so it still waits; only what its owner asked for is queued.
    expect([await waits(works), await pushes(works)]).toEqual([1, 1]);
  }, 240_000);

  it("figures in a helper's result are not sent back to the helper's chat to be worked out again", async () => {
    const helper = await prisma.run.findFirstOrThrow({ where: { trigger: "helper", status: "completed" } });
    const tell = async (threadId: string, botId: string, runId: string) => {
      await prisma.$transaction((tx) =>
        createThreadMessageInTransaction(tx as never, { threadId, role: "bot", botId, runId, blocks: [{ kind: "text", text: "The total comes to R18437.22." }] } as never),
      );
      for (const hook of runFinishedHooks) {
        await Promise.resolve(hook({ runId, outcome: "completed", spaceId: helper.spaceId, threadId, botId })).catch(() => undefined);
      }
      // Prompts are stored encrypted, so they are read first and compared here.
      return (await prisma.task.findMany({ where: { threadId }, select: { prompt: true } })).filter((t) => t.prompt.startsWith(NUMBER_GUARD_MARKER)).length;
    };
    expect(await tell(helper.threadId, helper.botId, helper.id)).toBe(0);
    // The same words in the Stick's own chat are checked, as before.
    const own = await prisma.run.findFirstOrThrow({ where: { botId: helper.botId, trigger: "helper_result" } });
    expect(await tell(own.threadId, own.botId, own.id)).toBe(1);
  });
});
