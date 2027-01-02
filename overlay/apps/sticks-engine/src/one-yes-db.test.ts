import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sticksBeforeAsk } from "../../../packages/adapters/src/approvals/approval-ask.ts";
import { InMemoryRealtimeFanout } from "../../../packages/adapters/src/index.ts";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";
import { instructionsVersionOf } from "../../../packages/adapters/src/tools/fleet/fleet-list.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askAnswerHooks, pressOnlyCards } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { waitingRows } from "./home.js";
import { DONE_MEANWHILE, OTHER_WAITS, REPLACED, tidyCards, YES_TAKEN } from "./open-cards.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ROLE_START, roleBlock } from "./role-training.js";
import { readsOwnTeam } from "./teammate-brief.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// Ray 2027-01-02: his chief of staff handed a change of the cashier's work to HR, who asked him five times for a yes to look at how
// the cashier is set up, and would have needed a second one for the change. On a real Postgres, with the engine's own runs: the
// owner writes to the chief, the chief hands it to HR, and HR reads and changes. The model is upstream's scripted one. All made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0168";
const AUTH_SECRET = "auth-secret-for-tests-" + "0168-0168-0168";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const ANN = "ann@acme.co";
const WAIT = { timeout: 120_000, interval: 500 };

describe("one yes for a change in what a Stick does", { timeout: 300_000 }, () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let uri: URL;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let tenant: Tenant;
  const people: Record<string, { id: string; bearer: string }> = {};
  const stick: Record<string, { id: string }> = {};
  const sys = <T>(fn: () => Promise<T>) => runAsSystem("test", fn);

  const start = async () => {
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
  };
  const stop = async () => {
    await handles?.stop();
    askAnswerHooks.length = 0;
    pressOnlyCards.length = 0;
    sticksRunNotes.length = 0;
  };
  const signIn = async (user: string, role: "owner" | "member") => {
    const id = engineUserId(tenant, user);
    const s = await openPulsarSession(handles.sql, { user, role, tenant: "acme", guest: false }, AUTH_SECRET, new Date(), {
      orgId: tenant.orgId, spaceId: tenant.spaceId, userId: id, userPrefix: tenant.userPrefix, platform: tenant.platform,
    });
    people[user] = { id, bearer: s.bearer };
  };
  const post = async (path: string, json: unknown, by = ANN) => {
    const res = await handles.app.request(path, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${people[by]!.bearer}` }, body: JSON.stringify({ json }) });
    expect(res.status, await res.clone().text()).toBeLessThan(400);
    return ((await res.json()) as { json?: { id?: string } }).json;
  };
  const hire = async (name: string, description: string, instructions = "", by = ANN) => {
    stick[name] = { id: (await post("/rpc/bots/create", { name, description, instructions }, by))!.id! };
  };
  const runsOf = (name: string, trigger = "bot_message") => prisma.run.findMany({ where: { botId: stick[name]!.id, trigger: trigger as never }, orderBy: { createdAt: "asc" }, include: { task: true } });
  const waiting = () => sys(() => waitingRows(handles.prisma, people[ANN]!.id));
  const question = async () => (await waiting()).map((w) => String(w.block.text));
  const tammyNow = async () => prisma.bot.findUniqueOrThrow({ where: { id: stick.Tammy!.id } });
  /** The owner tells the chief, the chief hands it on, and the one it went to has done what it can. */
  const handOver = async (job: string, to = "Bongani") => {
    const before = (await runsOf(to)).length;
    await post("/rpc/threads/send", { botId: stick.Thandi!.id, text: `Message the bot named ${to} saying ${job}` });
    await vi.waitFor(async () => {
      const runs = await runsOf(to);
      expect(runs.length).toBe(before + 1);
      const last = runs.at(-1)!;
      expect(["completed", "waiting_input"], `${last.status} ${last.error ?? ""}`).toContain(last.status);
      // What goes back to the chief has left, and the chief has passed it on.
      if (last.status === "completed") expect(last.botOutcomeReturnedAt).not.toBeNull();
      expect(await prisma.run.count({ where: { botId: stick.Thandi!.id, status: { in: ["queued", "running"] } } })).toBe(0);
    }, WAIT);
    return (await runsOf(to)).at(-1)!;
  };
  const rewrite = async (words: string, job = "") => `Rewrite the instructions of bot ${stick.Tammy!.id} at version ${instructionsVersionOf(await tammyNow())}${job && ` for the job ${job}`} to ${words}`;

  beforeAll(async () => {
    pg = await startPostgres();
    uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-one-yes-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-one-yes-data-"));
    await start();
    tenant = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "acme", publicKey: PUBLIC_KEY });
    await signIn(ANN, "owner");
    await signIn("mo@acme.co", "member");
    await hire("Thandi", "Chief of Staff");
    await hire("Bongani", "HR");
    await hire("Tammy", "Cashier", "Write down every sale. Ask about cash in the till.");
    await hire("Lindiwe", "Clerk", "File.", "mo@acme.co");
  }, 600_000);

  afterAll(async () => {
    await stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("HR looks at how the cashier is set up without asking anybody", async () => {
    const run = await handOver(`list the bots you manage with bot ${stick.Tammy!.id}`);
    expect(run.status).toBe("completed");
    expect(await question()).toEqual([]);
  });

  it("the change stands on one card, which says what is new, and the chief hears of it in plain words", async () => {
    const run = await handOver(await rewrite("Write down every sale and never ask about cash"));
    expect(run.status).toBe("waiting_input");
    const [text, ...more] = await question();
    expect(more).toEqual([]);
    expect(text).toContain("Change what Tammy does?\n\nNew:\n- Write down every sale and never ask about cash");
    expect(text).toContain("No longer:\n- Write down every sale. Ask about cash in the till.");
    const told = await vi.waitFor(async () => {
      const prompt = (await runsOf("Thandi")).at(-1)!.task.prompt;
      expect(prompt).toContain("a yes to this step: Change what a Stick does");
      return prompt;
    }, WAIT);
    expect(told).toContain("in one short sentence");
    expect(told).not.toContain("set_child_instructions");
  });

  it("handed over again, it asks nobody a second time", async () => {
    const [card] = await waiting();
    const run = await handOver(await rewrite("Write down every sale and never ask about cash"));
    expect(run.status).toBe("completed");
    expect((await waiting()).map((w) => w.waiting.message)).toEqual([card!.waiting.message]);
    expect(await prisma.externalEffect.findFirstOrThrow({ where: { runId: run.id, kind: "set_child_instructions" } })).toMatchObject({ status: "denied", result: { refused: "waits" } });
  });

  it("handed over in other words, the newer card takes the older one's place without a second notice", async () => {
    const [older] = await waiting();
    const heard = (await runsOf("Thandi")).length;
    const run = await handOver(await rewrite("Write down every sale and say in one line what you wrote"));
    expect(run.status).toBe("waiting_input");
    const cards = await waiting();
    expect(cards.map((c) => c.run)).toEqual([run.id]);
    expect(String(cards[0]!.block.text)).toContain("say in one line what you wrote");
    const closed = await prisma.message.findUniqueOrThrow({ where: { id: older!.waiting.message } });
    expect(JSON.stringify(closed.blocks)).toContain(REPLACED);
    expect(await prisma.run.findUniqueOrThrow({ where: { id: older!.run } })).toMatchObject({ status: "completed" });
    expect(await prisma.externalEffect.findFirstOrThrow({ where: { runId: older!.run, kind: "set_child_instructions" } })).toMatchObject({ status: "denied" });
    await new Promise((done) => setTimeout(done, 3_000)); // a notice would have come by now
    expect((await runsOf("Thandi")).length).toBe(heard);
  });

  it("a card that was put up twice before is tidied, and the newest stays", async () => {
    const waits = sticksBeforeAsk.waits;
    delete sticksBeforeAsk.waits;
    const run = await handOver(await rewrite("Write down every sale, in rand"));
    sticksBeforeAsk.waits = waits;
    expect(await waiting()).toHaveLength(2);
    const deps = { prisma: handles.prisma, realtime: new InMemoryRealtimeFanout(), asSystem: sys, answer: async () => false };
    expect(await tidyCards(deps)).toBe(1);
    expect(await tidyCards(deps)).toBe(0);
    expect((await waiting()).map((w) => w.run)).toEqual([run.id]);
  });

  it("the card is still there after the engine was started again, and one yes changes the cashier", async () => {
    const [before] = await waiting();
    await stop();
    await start();
    const [card, ...more] = await waiting();
    expect(more).toEqual([]);
    expect(card!.waiting.message).toBe(before!.waiting.message);
    expect((await tammyNow()).instructions).toContain("Ask about cash in the till");
    await post("/rpc/threads/answer", { botId: stick.Bongani!.id, runId: card!.run, messageId: card!.waiting.message, answer: "allow" });
    await vi.waitFor(async () => expect((await tammyNow()).instructions).toContain("Write down every sale, in rand"), WAIT);
    await vi.waitFor(async () => expect(await question()).toEqual([]), WAIT);
  });

  it("another job is on the same card, and after the yes its title and its training are the new ones, and it is said", async () => {
    const cashier = roleBlock(["Cashier"]);
    await prisma.bot.update({ where: { id: stick.Tammy!.id }, data: { description: "Cashier (She/her)", instructions: `Write down every sale, in rand\n\n${cashier}` } });
    const heard = (await runsOf("Thandi")).length;
    const run = await handOver(await rewrite("Write down what the owner sold", "Sales recorder"));
    expect(run.status).toBe("waiting_input");
    const [card, ...more] = await waiting();
    expect(more).toEqual([]);
    expect(String(card!.block.text)).toContain("Change what Tammy does?\n\nJob: Cashier becomes Sales recorder.\n\nNew:\n- Write down what the owner sold");
    expect(String(card!.block.text)).not.toContain("platform");
    expect(await tammyNow()).toMatchObject({ description: "Cashier (She/her)" });
    await post("/rpc/threads/answer", { botId: stick.Bongani!.id, runId: card!.run, messageId: card!.waiting.message, answer: "allow" });
    await vi.waitFor(async () => expect(await tammyNow()).toMatchObject({ description: "Sales recorder (She/her)" }), WAIT);
    await vi.waitFor(async () => {
      const { instructions } = await tammyNow();
      expect(instructions).toContain("Write down what the owner sold");
      expect(instructions).toContain("Your role: Sales recorder.");
      expect(instructions).not.toContain("Your role: Cashier.");
      expect(instructions.split(ROLE_START)).toHaveLength(2);
    }, WAIT);
    const done = await vi.waitFor(async () => {
      const effect = await prisma.externalEffect.findFirstOrThrow({ where: { runId: card!.run, kind: "set_child_instructions" } });
      expect(effect.status).toBe("completed");
      return effect;
    }, WAIT);
    expect(JSON.stringify(done.result)).toContain("Tammy's job is Sales recorder now");
    // HR's answer goes back to the chief, who is in the owner's chat.
    await vi.waitFor(async () => expect((await runsOf("Thandi")).length).toBeGreaterThan(heard + 1), WAIT);
  });

  /** The owner writes to the chief in its own chat, and the chief has done what it can. Written while it is at work, it waits for its turn. */
  const tell = async (text: string) => {
    await vi.waitFor(async () => expect(await prisma.run.count({ where: { botId: { in: [stick.Thandi!.id, stick.Bongani!.id] }, status: { in: ["queued", "running"] } } })).toBe(0), WAIT);
    const before = new Set((await prisma.run.findMany({ where: { botId: stick.Thandi!.id, trigger: { in: ["user", "follow_up"] } }, select: { id: true } })).map((r) => r.id));
    await post("/rpc/threads/send", { botId: stick.Thandi!.id, text });
    return vi.waitFor(async () => {
      const runs = await prisma.run.findMany({ where: { botId: stick.Thandi!.id, trigger: { in: ["user", "follow_up"] } } });
      const mine = runs.filter((r) => !before.has(r.id));
      expect(mine).toHaveLength(1);
      expect(["completed", "waiting_input"], `${mine[0]!.status} ${mine[0]!.error ?? ""}`).toContain(mine[0]!.status);
      return mine[0]!;
    }, WAIT);
  };
  const allow = (who: string, card: { run: string; waiting: { message: string } }) =>
    post("/rpc/threads/answer", { botId: stick[who]!.id, runId: card.run, messageId: card.waiting.message, answer: "allow" });

  it("the chief's card and HR's for the same Stick are one: HR hears that the owner's own waits, and after the yes nothing is left", async () => {
    const run = await tell(await rewrite("Write down what the owner sold, in rand", ""));
    expect(run.status).toBe("waiting_input");
    const other = await handOver(await rewrite("Write down what the owner sold, in rand and cents"));
    expect(other.status).toBe("completed");
    const cards = await waiting();
    expect(cards.map((c) => c.run)).toEqual([run.id]);
    await allow("Thandi", cards[0]!);
    await vi.waitFor(async () => expect((await tammyNow()).instructions).toContain("Write down what the owner sold, in rand"), WAIT);
    await vi.waitFor(async () => expect(await question()).toEqual([]), WAIT);
  });

  it("a card that was up before the other one had its yes is closed by it", async () => {
    const waits = sticksBeforeAsk.waits;
    delete sticksBeforeAsk.waits;
    const run = await tell(await rewrite("Write down every sale of the day"));
    await handOver(await rewrite("Write down every sale of the day, please"));
    sticksBeforeAsk.waits = waits;
    const cards = await waiting();
    expect(cards).toHaveLength(2);
    await allow("Thandi", cards.find((c) => c.run === run.id)!);
    await vi.waitFor(async () => expect((await tammyNow()).instructions).toContain("Write down every sale of the day"), WAIT);
    await vi.waitFor(async () => expect(await question()).toEqual([]), WAIT);
    const closed = await prisma.message.findUniqueOrThrow({ where: { id: cards.find((c) => c.run !== run.id)!.waiting.message } });
    expect(JSON.stringify(closed.blocks)).toContain(DONE_MEANWHILE);
  });

  it.each(["user", "follow_up"])("a yes typed under two cards (%s) is the yes to the newest: the change is made, the older one goes, and no third comes", async (trigger) => {
    const waits = sticksBeforeAsk.waits;
    delete sticksBeforeAsk.waits;
    const older = await tell(await rewrite(`Write down every sale, and say thanks, ${trigger}`));
    const run = await tell(await rewrite(`Write down every sale, and say thank you, ${trigger}`));
    sticksBeforeAsk.waits = waits;
    expect((await waiting()).map((c) => c.run).sort()).toEqual([older.id, run.id].sort());
    // What the Stick does with that yes: it starts afresh in the same chat and wants to make the same change again.
    const { spaceId, botId, threadId, userId } = run;
    const yes = await prisma.message.create({ data: { threadId, role: "user", blocks: [{ kind: "text", text: "Yes" }], authorUserId: userId, seq: trigger === "user" ? 1_000_000 : 2_000_000 } as never });
    const task = await prisma.task.create({ data: { spaceId, botId, threadId, userId, prompt: "Yes", status: "completed" } as never });
    const next = await prisma.run.create({ data: { spaceId, botId, threadId, userId, taskId: task.id, status: "completed", trigger, sourceMessageId: yes.id } as never });
    const request = { botId: stick.Tammy!.id, instructions: "Write down every sale and be kind", expectedVersion: "x" };
    const asked = { stick: stick.Thandi!.id, thread: threadId, run: next.id, kind: "set_child_instructions", request, ownerStarted: true };
    // A Stick uses the owner's computer, so answers count on the phone (held-sign-ins.ts): it takes a press there.
    await handles.sql(`INSERT INTO sticks_computer_use (login, bot_id, org, space_id, user_id, stick) VALUES ('in_pc', $1, $2, $3, $4, 'Thandi')`, [stick.Lindiwe!.id, tenant.orgId, spaceId, userId]);
    expect(await sticksBeforeAsk.waits!(asked)).toEqual({ told: OTHER_WAITS });
    await handles.sql(`DELETE FROM sticks_computer_use`);
    await handles.sql(`INSERT INTO sticks_typed_since (user_id, since) VALUES ($1, now() + interval '1 hour')`, [userId]); // typed before it counted again
    expect(await sticksBeforeAsk.waits!(asked)).toEqual({ told: OTHER_WAITS });
    await handles.sql(`DELETE FROM sticks_typed_since`);
    expect(await sticksBeforeAsk.waits!(asked)).toEqual({ told: YES_TAKEN });
    await vi.waitFor(async () => expect((await tammyNow()).instructions).toContain(`say thank you, ${trigger}`), WAIT);
    await vi.waitFor(async () => expect(await question()).toEqual([]), WAIT);
  });

  it("no change of job makes an HR Stick", async () => {
    const run = await handOver(await rewrite("Hire people", "HR"));
    expect(run.status).toBe("completed");
    expect(await question()).toEqual([]);
    expect((await tammyNow()).description).toBe("Sales recorder (She/her)");
  });

  it("a Stick that isn't HR or the chief still asks before it reads another one", async () => {
    const run = await handOver(`list the bots you manage with bot ${stick.Bongani!.id}`, "Tammy");
    expect(run.status).toBe("waiting_input");
    expect(await question()).toEqual(["May I look at how Bongani is set up?\n\nI only read it. Nothing changes."]);
  });

  it("without a yes only for the owner's own Sticks, in work that the owner asked for", async () => {
    const ann = people[ANN]!.id;
    const look = (name: string, asker: { userId: string; unasked?: true } | undefined, who = "Bongani") =>
      readsOwnTeam({ query: handles.sql, asker: async () => asker }, { stick: stick[who]!.id, run: "r", someoneElse: false, id: stick[name]!.id });
    expect(await look("Tammy", { userId: ann })).toBe(true);
    expect(await look("Tammy", { userId: ann }, "Thandi")).toBe(true);
    expect(await look("Tammy", { userId: ann }, "Tammy")).toBe(false);
    expect(await look("Lindiwe", { userId: ann })).toBe(false); // another person's
    expect(await look("Tammy", { userId: people["mo@acme.co"]!.id })).toBe(false);
    expect(await look("Tammy", { userId: ann, unasked: true })).toBe(false);
    expect(await look("Tammy", undefined)).toBe(false);
    const other = await registerTenant(handles.sql, { tenant: "globex", site: "globex.usesticks.com", company: "globex", publicKey: PUBLIC_KEY });
    const away = await prisma.bot.create({ data: { spaceId: other.spaceId, userId: ann, name: "Zodwa", description: "Clerk", instructions: "", color: "#3E63DD" } as never });
    stick.Zodwa = { id: away.id };
    expect(await look("Zodwa", { userId: ann })).toBe(false); // another business
  });
});
