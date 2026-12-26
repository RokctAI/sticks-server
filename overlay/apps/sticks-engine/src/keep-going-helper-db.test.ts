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
import { userProgressClientNonce } from "../../../packages/adapters/src/runs/lifecycle/user-progress.ts";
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
  it("a question, a hanging helper and a stop by a person end the wait; what the owner asks meanwhile is done", async () => {
    const job = "Keep working in the background on the price list";
    const asks = await stickAtWork("Asks", job);
    const hangs = await stickAtWork("Hangs", job);
    const stops = await stickAtWork("Stops", job);
    const works = await stickAtWork("Works", job);
    const helperOf = (s: { botId: string }) => prisma.run.findFirstOrThrow({ where: { botId: s.botId, trigger: "helper" } });

    // What its owner asks meanwhile is done at once, and starts no push either.
    await rpc("threads/send", { botId: works.botId, text: "Thanks" });
    await until("the owner's second message to be answered", async () => (await prisma.run.count({ where: { botId: works.botId, trigger: "user", status: "completed" } })) === 2);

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
    // This one's helper really works, so it still waits.
    expect([await waits(works), await pushes(works)]).toEqual([1, 0]);
  }, 240_000);

  type At = { id: string; threadId: string; botId: string; spaceId: string };
  /** Posts what a run says: its reply, with what its tools answered, or a message on the way to it. */
  const says = async (run: At, text: string, answers: string[] = [], onTheWay = false) => {
    const steps = answers.length ? [{ kind: "steps", steps: [{ label: "Calculate", count: answers.length, tool: "use_tool", calls: answers.map((result) => ({ arguments: "{}", result })) }] }] : [];
    await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx as never, { threadId: run.threadId, role: "bot", botId: run.botId, runId: run.id, blocks: [...steps, ...(text ? [{ kind: "text", text }] : [])], ...(onTheWay ? { clientNonce: userProgressClientNonce(run.id) } : {}) } as never),
    );
  };
  /** The same, and lets the end of that run be looked at. */
  const replies = async (run: At, text: string, answers: string[] = []) => {
    await says(run, text, answers);
    await ends(run);
  };
  const ends = async (run: At) => {
    for (const hook of runFinishedHooks) {
      await Promise.resolve(hook({ runId: run.id, outcome: "completed", spaceId: run.spaceId, threadId: run.threadId, botId: run.botId })).catch(() => undefined);
    }
  };
  /** The number checks a chat got. Prompts are stored encrypted, so they are read first and compared here. */
  const checks = async (threadId: string) =>
    (await prisma.task.findMany({ where: { threadId }, orderBy: { createdAt: "asc" }, select: { prompt: true } })).map((t) => t.prompt).filter((p) => p.startsWith(NUMBER_GUARD_MARKER));
  const tell = async (threadId: string, botId: string, runId: string) => {
    const { spaceId } = await prisma.run.findUniqueOrThrow({ where: { id: runId } });
    await replies({ id: runId, threadId, botId, spaceId }, "The total comes to R18437.22.");
    return (await checks(threadId)).length;
  };

  it("figures in a helper's result are not sent back to the helper's chat to be worked out again", async () => {
    const helper = await prisma.run.findFirstOrThrow({ where: { trigger: "helper", status: "completed" } });
    expect(await tell(helper.threadId, helper.botId, helper.id)).toBe(0);
    // The same words in the Stick's own chat are checked, as before.
    const own = await prisma.run.findFirstOrThrow({ where: { botId: helper.botId, trigger: "helper_result" } });
    expect(await tell(own.threadId, own.botId, own.id)).toBe(1);
  });

  it("a figure from the calculator stands, also as a person writes it; one that nobody gave is sent back (queue item 982)", async () => {
    const { botId, threadId, spaceId } = await stickAtWork("Sums", "Hello");
    const run = await prisma.run.findFirstOrThrow({ where: { botId, trigger: "user" } });
    const at = { id: run.id, threadId, botId, spaceId };
    await replies(at, "The total is R18,437.22. You are R90,000 short, a margin of 23.7%.", ['{"result":"18437.22"}', '{"result":"-90000"}', '{"result":"0.2368421053"}']);
    expect(await checks(threadId)).toEqual([]);
    await replies(at, "The total comes to R57,310.", ['{"result":"-90000"}']);
    const got = await checks(threadId);
    expect(got).toHaveLength(1);
    expect(got[0]).toContain("your instructions: 57310.");
    // A long answer that was not kept whole: the figure may stand in what is missing.
    await replies(at, "The stock is worth R71,204.", ["[result not kept]"]);
    expect(await checks(threadId)).toHaveLength(1);
  }, 120_000);

  it("what a helper worked out in its head is checked when the Stick passes it on, what it looked up isn't (queue item 810)", async () => {
    const { botId, threadId, spaceId } = await stickAtWork("Report", "Work for 2 seconds in the background on the price list");
    const back = await until("the helper's result to be read", () => prisma.run.findFirst({ where: { botId, trigger: "helper_result", status: "completed" } }));
    const helper = await prisma.run.findFirstOrThrow({ where: { botId, trigger: "helper" } });
    // The helper read the sales, and worked a total out in its head.
    const found = "Sales were R41,250.50. The total comes to R18,437.22.";
    await replies({ id: helper.id, threadId: helper.threadId, botId, spaceId }, found, ['{"sales":41250.5}']);
    const card = await prisma.message.findUniqueOrThrow({ where: { id: helper.sourceMessageId! } });
    await prisma.message.update({ where: { id: card.id }, data: { blocks: (card.blocks as Array<{ kind: string }>).map((b) => (b.kind === "subagent" ? { ...b, result: found } : b)) as never } });
    const task = await prisma.task.findUniqueOrThrow({ where: { id: back.taskId } });
    await prisma.task.update({ where: { id: task.id }, data: { prompt: task.prompt.replace(/(<helper_result [^>]*>)[\s\S]*(<\/helper_result>)/, `$1\n${found}\n$2`) } });

    const own = { id: back.id, threadId, botId, spaceId };
    await replies(own, "Your sales were R41,250.50.");
    expect(await checks(threadId)).toEqual([]);
    await replies(own, "Your sales were R41,250.50 and the total is R18,437.22.");
    const got = await checks(threadId);
    expect(got).toHaveLength(1);
    expect(got[0]).toContain("your instructions: 18437.22. Your subagent or another Stick gave 18437.22 without a tool result");
    // Worked out again with the calculator, it stands.
    await replies(own, "The total is R18,437.22.", ['{"result":"18437.22"}']);
    expect(await checks(threadId)).toHaveLength(1);
  }, 120_000);

  it("what another Stick worked out in its head is checked when a Stick passes it on, what it looked up isn't (queue item 1037)", async () => {
    const ledger = (await rpc<{ id: string }>("bots/create", { name: "Ledger", title: "Ledger", description: "", instructions: "" })).id;
    const { botId, threadId, spaceId } = await stickAtWork("Chief", "Message the bot named Ledger saying Add up October");
    const back = await until("the answer to be read", () => prisma.run.findFirst({ where: { botId, trigger: "bot_message", status: "completed" } }));
    const asked = await prisma.run.findFirstOrThrow({ where: { botId: ledger, trigger: "bot_message" } });
    const answer = await prisma.message.findUniqueOrThrow({ where: { id: back.sourceMessageId! } });
    const request = await prisma.message.findUniqueOrThrow({ where: { id: asked.sourceMessageId! } });
    // It really went the way of a quiet answer: Ledger's chat keeps the card, and no reply.
    const block = (answer.blocks as Array<{ kind: string; returnToMessageId?: string }>).find((b) => b.kind === "bot_message_received");
    expect((await prisma.message.findUniqueOrThrow({ where: { id: block!.returnToMessageId! } })).runId).toBe(asked.id);

    const write = async (id: string, kind: string, text: string, runId: string) => {
      const m = await prisma.message.findUniqueOrThrow({ where: { id } });
      await prisma.message.update({ where: { id }, data: { blocks: (m.blocks as Array<{ kind: string }>).map((b) => (b.kind === kind ? { ...b, text } : b)) as never } });
      const { taskId } = await prisma.run.findUniqueOrThrow({ where: { id: runId } });
      const task = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
      expect(task.prompt).toMatch(/<bot_message from="/);
      await prisma.task.update({ where: { id: taskId }, data: { prompt: task.prompt.replace(/(<bot_message [^>]*>)[\s\S]*(<\/bot_message>)/, `$1\n${text}\n$2`) } });
    };
    // Chief made a figure up in what it asked. Ledger read the sales, worked a total out in its head and gave Chief's own figure back.
    await write(request.id, "bot_message_received", "Add up October. I think it is R99,111.50.", asked.id);
    await write(answer.id, "bot_message_received", "Sales were R41,250.50. The total comes to R18,437.22, not R99,111.50.", back.id);
    await says({ id: asked.id, threadId: asked.threadId, botId: ledger, spaceId }, "", ['{"sales":41250.5}']);
    // What message_bot answers holds Chief's own message; the scripted model keeps no answers, so it is put there.
    const first = await prisma.run.findFirstOrThrow({ where: { botId, trigger: "user" } });
    const sent = (await prisma.message.findMany({ where: { runId: first.id, role: "bot" }, select: { id: true, toolHistory: true } })).find((m) => m.toolHistory)!;
    const result = JSON.stringify({ ok: true, delivered: "Add up October. I think it is R99,111.50." });
    await prisma.message.update({ where: { id: sent.id }, data: { toolHistory: JSON.stringify({ steps: [{ tool: "message_bot", calls: [{ arguments: "{}", result }] }] }) } });

    const own = { id: back.id, threadId, botId, spaceId };
    await replies(own, "Your sales were R41,250.50.");
    expect(await checks(threadId)).toEqual([]);
    await replies(own, "Your sales were R41,250.50 and the total is R18,437.22, not R99,111.50.");
    const got = await checks(threadId);
    expect(got).toHaveLength(1);
    expect(got[0]).toContain("your instructions: 18437.22, 99111.5. Your subagent or another Stick gave 18437.22, 99111.5 without a tool result");
    // Nothing is started in the other Stick's chat: its answer was on its way already.
    expect(await checks(asked.threadId)).toEqual([]);
    // Worked out again with the calculator, they stand.
    await replies(own, "The total is R18,437.22, not R99,111.50.", ['{"result":"18437.22"}', '{"result":"99111.5"}']);
    expect(await checks(threadId)).toHaveLength(1);
    // Had the check itself asked Ledger, the answer would not be checked again: two Sticks could go on for ever.
    await prisma.task.update({ where: { id: first.taskId }, data: { prompt: `${NUMBER_GUARD_MARKER} Work each of them out again.` } });
    const before = await checks(threadId);
    await replies(own, "The total is R55,123.45.");
    expect(await checks(threadId)).toEqual(before);
  }, 120_000);

  it("another Stick is taken at its word when nobody can say what it had to go by (queue item 1037)", async () => {
    const other = (await rpc<{ id: string }>("bots/create", { name: "Stock", title: "Stock", description: "", instructions: "" })).id;
    const { botId, threadId, spaceId } = await stickAtWork("Buyer", "Message the bot named Stock saying Count the shelves");
    const back = await until("the answer to be read", () => prisma.run.findFirst({ where: { botId, trigger: "bot_message", status: "completed" } }));
    const asked = await prisma.run.findFirstOrThrow({ where: { botId: other, trigger: "bot_message" } });
    const answer = await prisma.message.findUniqueOrThrow({ where: { id: back.sourceMessageId! } });
    await prisma.message.update({ where: { id: answer.id }, data: { blocks: (answer.blocks as Array<{ kind: string }>).map((b) => (b.kind === "bot_message_received" ? { ...b, text: "The stock is worth R71,204." } : b)) as never } });
    const own = { id: back.id, threadId, botId, spaceId };
    // Still at work, so what its tools answered isn't kept yet.
    await prisma.run.update({ where: { id: asked.id }, data: { status: "running" } });
    await replies(own, "The stock is worth R71,204.");
    // It is done, and a part of what it read wasn't kept.
    await prisma.run.update({ where: { id: asked.id }, data: { status: "completed" } });
    await says({ id: asked.id, threadId: asked.threadId, botId: other, spaceId }, "", ["[result not kept]"]);
    await replies(own, "The stock is worth R71,204.");
    expect(await checks(threadId)).toEqual([]);
  }, 120_000);

  it("what a Stick told its owner on the way to its reply is checked too (queue item 1037)", async () => {
    const at = async (name: string) => {
      const { botId, threadId, spaceId } = await stickAtWork(name, "Hello");
      const run = await prisma.run.findFirstOrThrow({ where: { botId, trigger: "user" } });
      return { id: run.id, threadId, botId, spaceId };
    };
    const wrong = await at("Way one");
    await says(wrong, "I am at it, give me 45 minutes. So far it comes to R57,310.", [], true);
    await replies(wrong, "The list is ready.", ['{"rows":12}']);
    const got = await checks(wrong.threadId);
    expect(got).toHaveLength(1);
    expect(got[0]).toContain("while you were working has figures that did not come from the calculate tool, the person, or your instructions: 57310.");
    expect(got[0]).not.toContain("Your last reply has figures");

    // A figure that a tool gave in the same run stands.
    const right = await at("Way two");
    await says(right, "So far it comes to R57,310.", [], true);
    await replies(right, "The list is ready.", ['{"result":"57310"}']);
    expect(await checks(right.threadId)).toEqual([]);
  }, 120_000);
});
