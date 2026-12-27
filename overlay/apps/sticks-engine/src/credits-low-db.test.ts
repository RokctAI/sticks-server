import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sticksCallObservers } from "../../../packages/adapters/src/runs/turn/run-model.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { clearThread, runFinishedHooks } from "../../../packages/db/src/threads/events.ts";
import { createThreadMessageInTransaction } from "../../../packages/db/src/threads/messages.ts";
import { deleteEngineAccount } from "./account-delete.js";
import { forgetGoneChats } from "./chat-memory-forget.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// The early summary when credits run low (agent queue item 956), on a real Postgres and a shared engine with two
// businesses, through the engine's own hooks and upstream's own summariser (compactHistory). Two things are stand-ins:
// Pulsar, which knows the businesses by their address, and the model behind the summary. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0956";
const AUTH_SECRET = "auth-secret-for-tests-" + "0956-0956-0956";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

type Written = { site: string; tenant: string; chat: string; facts: string };

describe("the early summary when a business's credits run low, on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  const tenants: Record<string, Tenant> = {};
  /** The businesses that Pulsar says are low, by address. */
  const low = new Set<string>();
  let written: Written[] = [];
  let paths: string[] = [];
  /** What each business's Pulsar keeps, by address: chat -> the round of the chat it is about. */
  const kept: Record<string, Map<string, number>> = { "acme.usesticks.com": new Map(), "globex.usesticks.com": new Map() };
  /** Stick name -> its ids. */
  const sticks: Record<string, { id: string; threadId: string; spaceId: string; userId: string }> = {};

  const signIn = async (tenant: string, user: string) => {
    const t = tenants[tenant]!;
    const userId = engineUserId(t, user);
    await openPulsarSession(handles.sql, { user, role: "owner", tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId, userPrefix: t.userPrefix, platform: t.platform,
    });
    return userId;
  };
  const hire = async (tenant: string, name: string, userId: string) => {
    const id = randomUUID();
    const { spaceId } = tenants[tenant]!;
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'Works', '', '#A97EFE', now(), now())`,
      [id, spaceId, userId, name],
    );
    await ensureStickSetup(handles.sql, { id, spaceId, userId });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: id } });
    sticks[name] = { id, threadId: thread.id, spaceId, userId };
  };
  const say = async (stick: string, text: string) => {
    const { threadId, userId } = sticks[stick]!;
    await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx as never, { threadId, role: "user", authorUserId: userId, blocks: [{ kind: "text", text }] } as never),
    );
  };
  /** A run of this Stick ends, and every hook the engine set up is told, as finalizeRun does. */
  const finishRun = async (stick: string) => {
    const { id: botId, threadId, spaceId, userId } = sticks[stick]!;
    const task = await prisma.task.create({ data: { spaceId, botId, threadId, userId, status: "completed", prompt: "test" } });
    const run = await prisma.run.create({ data: { spaceId, botId, threadId, userId, status: "completed", taskId: task.id, trigger: "user" } });
    for (const hook of runFinishedHooks) await Promise.resolve(hook({ runId: run.id, outcome: "completed", spaceId, threadId, botId })).catch(() => undefined);
  };
  const cursor = async (stick: string) =>
    prisma.thread.findUniqueOrThrow({ where: { id: sticks[stick]!.threadId }, select: { historyCompactedUpToSeq: true, historyCompactionSummary: true } });
  const chats = () => written.map((w) => Object.keys(sticks).find((s) => sticks[s]!.threadId === w.chat)).sort();
  const renewed = async (site: string) => {
    const res = await handles.app.request("/internal/credits/renewed", {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "cycle", site }),
    });
    expect(res.status).toBe(200);
  };

  /** Upstream's summariser with a stand-in model, asked for its credits like a real one (pi-usage.ts). */
  const useStandInModel = () => {
    const executor = handles.executor as unknown as Record<string, unknown>;
    executor.resolveModel = async (scope: { userId: string; spaceId: string }) => ({ provider: "stand-in", id: "m", callObserver: sticksCallObservers[0]!(scope) });
    const runtime = handles.runtime as unknown as Record<string, unknown>;
    const described = handles.runtime.describe();
    runtime.describe = () => ({ ...described, capabilities: { ...described.capabilities, compaction: true } });
    runtime.run = async function* (req: { runId: string; threadId: string; usageOperationKind?: "compaction"; model: { callObserver: ReturnType<(typeof sticksCallObservers)[number]> } }) {
      const observer = req.model.callObserver!;
      const id = await observer.beforeCall({
        callId: randomUUID(), runId: req.runId, ...(req.usageOperationKind ? { operationKind: req.usageOperationKind } : {}),
        provider: "stand-in", modelId: "m", inputTokensEstimate: 1, maxOutputTokens: 10,
      });
      await observer.afterCall(id, null);
      yield { type: "done", text: `What was agreed in ${req.threadId}` };
    };
  };

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const site = String(req.headers["x-sticks-site"]);
        paths.push(`${site} ${req.url}`);
        let answer: Record<string, unknown> | undefined;
        if (req.url === "/credits/balance") answer = { ok: true, balance_micros: 5_000_000, used_percent: low.has(site) ? 85 : 14, low: low.has(site) };
        if (req.url === "/engram/remember") {
          const { tenant, chat, facts, round } = JSON.parse(raw) as Written & { round: number };
          written.push({ site, tenant, chat, facts });
          kept[site]!.set(chat, round);
          answer = { ok: true };
        }
        if (req.url === "/engram/chats") answer = { ok: true, chats: [...kept[site]!].map(([chat, round]) => ({ chat, round })) };
        if (req.url === "/engram/forget") {
          const { chats } = JSON.parse(raw) as { chats: string[] };
          answer = { ok: true, forgotten: chats.filter((c) => kept[site]!.delete(c)).length };
        }
        res.statusCode = answer ? 200 : 404;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(answer ?? { ok: false, reason: "not_found" }));
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-low-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-low-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_SHARED_ENGINE: "1" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    for (const tenant of ["acme", "globex"]) {
      tenants[tenant] = await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: PUBLIC_KEY });
      await setTenantPulsar(handles.sql, tenant, pulsarUrl);
    }
    await hire("acme", "Sam", await signIn("acme", "ann@acme.co"));
    await hire("globex", "Thabo", await signIn("globex", "gus@globex.co"));
    await hire("globex", "Mandy", await signIn("globex", "kim@globex.co"));
    await hire("globex", "Lebo", sticks.Mandy!.userId);
    for (const stick of ["Sam", "Thabo", "Mandy", "Lebo"]) await say(stick, `Hello ${stick}`);
    // Lebo's chat was last used two days ago.
    await prisma.message.updateMany({ where: { threadId: sticks.Lebo!.threadId }, data: { createdAt: new Date(Date.now() - 2 * 86_400_000) } });
    // Mandy's chat was summarised before, up to its first message.
    await prisma.thread.update({ where: { id: sticks.Mandy!.threadId }, data: { historyCompactedUpToSeq: 0, historyCompactionSummary: "Kim likes short answers." } });
    await say("Mandy", "Make the third one blue");
    useStandInModel();
  }, 600_000);

  beforeEach(() => {
    written = [];
    paths = [];
  });

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("a business with enough credits gets none", async () => {
    await finishRun("Sam");
    await finishRun("Thabo");
    expect(paths.filter((p) => p.endsWith("/credits/balance"))).toEqual(expect.arrayContaining(["acme.usesticks.com /credits/balance", "globex.usesticks.com /credits/balance"]));
    expect(written).toEqual([]);
  });

  it("the business that is low gets one summary of its own chats of today, everybody's, and the other none", async () => {
    low.add("globex.usesticks.com");
    await finishRun("Sam");
    expect(written).toEqual([]);
    await finishRun("Thabo");
    expect(chats()).toEqual(["Mandy", "Thabo"]);
    for (const w of written) expect(w).toEqual({ site: "globex.usesticks.com", tenant: "globex", chat: w.chat, facts: `What was agreed in ${w.chat}` });
    // Once only, whichever of its Sticks finishes next.
    await finishRun("Mandy");
    await finishRun("Thabo");
    await finishRun("Sam");
    expect(written).toHaveLength(2);
  });

  it("the summary reserved no credits, and each chat still has its messages", async () => {
    expect(await cursor("Thabo")).toEqual({ historyCompactedUpToSeq: null, historyCompactionSummary: `What was agreed in ${sticks.Thabo!.threadId}` });
    expect((await cursor("Mandy")).historyCompactedUpToSeq).toBe(0);
    expect((await cursor("Sam")).historyCompactionSummary).toBeNull();
    expect(await handles.sql(`SELECT run_id FROM sticks_credit_runs WHERE run_id LIKE 'compact:%'`, [])).toEqual([]);
  });

  it("another business's renewal changes nothing for it; its own does", async () => {
    await renewed("acme.usesticks.com");
    await finishRun("Thabo");
    expect(written).toEqual([]);
    await renewed("globex.usesticks.com");
    await finishRun("Mandy");
    expect(chats()).toEqual(["Mandy", "Thabo"]);
  });

  it("two businesses that are low each get their own", async () => {
    low.add("acme.usesticks.com");
    await Promise.all([finishRun("Sam"), finishRun("Sam"), finishRun("Thabo")]);
    expect(written).toEqual([{ site: "acme.usesticks.com", tenant: "acme", chat: sticks.Sam!.threadId, facts: `What was agreed in ${sticks.Sam!.threadId}` }]);
  });

  // What Pulsar keeps of a chat goes with the chat (chat-memory-forget.ts, agent queue item 1019).
  const forget = () => forgetGoneChats({ query: handles.sql, secret: ENGINE_SECRET });
  const keptOf = (tenant: string) =>
    [...kept[`${tenant}.usesticks.com`]!.keys()].map((c) => Object.keys(sticks).find((s) => sticks[s]!.threadId === c)).sort();

  it("nothing is forgotten while the chats are here, also when the person's account is deleted and the business keeps the chat", async () => {
    expect([keptOf("acme"), keptOf("globex")]).toEqual([["Sam"], ["Mandy", "Thabo"]]);
    await deleteEngineAccount(handles.sql, tenants.globex!, "gus@globex.co");
    expect(await prisma.thread.count({ where: { id: sticks.Thabo!.threadId } })).toBe(1);
    expect(await forget()).toEqual({ forgotten: 0, failed: [] });
    expect([keptOf("acme"), keptOf("globex")]).toEqual([["Sam"], ["Mandy", "Thabo"]]);
  });

  it("a chat that was emptied is forgotten, also when it was summarised again before the next look", async () => {
    const { id: botId, threadId, spaceId } = sticks.Mandy!;
    await clearThread(prisma, { spaceId, threadId, botId });
    expect(await forget()).toEqual({ forgotten: 1, failed: [] });
    expect([keptOf("acme"), keptOf("globex")]).toEqual([["Sam"], ["Thabo"]]);
    const thabo = sticks.Thabo!;
    await clearThread(prisma, { spaceId: thabo.spaceId, threadId: thabo.threadId, botId: thabo.id });
    await prisma.thread.update({ where: { id: thabo.threadId }, data: { historyCompactionSummary: "A new talk." } });
    expect(await forget()).toEqual({ forgotten: 1, failed: [] });
    expect([keptOf("acme"), keptOf("globex")]).toEqual([["Sam"], []]);
  });

  it("a deleted Stick's chat is forgotten, and another business's stays", async () => {
    kept["globex.usesticks.com"]!.set(sticks.Thabo!.threadId, 1);
    await prisma.bot.delete({ where: { id: sticks.Sam!.id } });
    expect(await forget()).toEqual({ forgotten: 1, failed: [] });
    expect([keptOf("acme"), keptOf("globex")]).toEqual([[], ["Thabo"]]);
  });
});
