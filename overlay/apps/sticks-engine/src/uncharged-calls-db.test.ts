import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sticksModelChoosers } from "../../../packages/adapters/src/runs/assembly/run-assembly-capabilities.ts";
import { compactHistory } from "../../../packages/adapters/src/runtime/context/history-compaction.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { createThreadMessageInTransaction } from "../../../packages/db/src/threads/messages.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { homeView } from "./home.js";
import { ensurePluginDraftTable } from "./plugin-draft-store.js";
import { CREDIT_RUNS_STICK_SQL, CREDIT_RUNS_TABLE_SQL } from "./pulsar-credits.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// AI work that no credit is taken for is counted (agent queue item 753), on a real Postgres, through the engine's own Auto
// choice, second look and chat summaries. The model gateway is a stand-in that answers as Anthropic does. Made-up people.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0753";
const AUTH_SECRET = "auth-secret-for-tests-" + "0753-0753-0753";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const [CHEAPEST, , STRONGEST] = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"] as const;

type OnUs = { usd: number; percent: number | null; kinds: Array<{ kind: string; calls: number; usd: number }> };

describe("AI work that no credit is taken for", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let gateway: Server;
  const before = { url: process.env.STICKS_GATEWAY_URL, dir: process.env.STICKS_SECRETS_DIR };
  const tenants: Record<string, Tenant> = {};
  const sticks: Record<string, { id: string; threadId: string; spaceId: string; userId: string }> = {};
  let asked: Array<{ model: string; prompt: string }> = [];
  let answer = "haiku";
  const START = new Date(Date.now() - 60_000);

  const hire = async (tenant: string, name: string, userId: string, model: string | null = null) => {
    const id = randomUUID();
    const { spaceId } = tenants[tenant]!;
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "modelProvider", "modelId", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'Works', '', '#A97EFE', $5, $6, now(), now())`,
      [id, spaceId, userId, name, model ? "anthropic" : null, model],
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
  /** Counting never holds a Stick up, so it lands a moment after the answer. */
  const settled = () => new Promise((done) => setTimeout(done, 300));
  const platform = async () => {
    const deps = { prisma: handles.prisma, query: handles.sql, metered: true, asSystem: <T>(fn: () => Promise<T>) => runAsSystem("not charged test", fn) };
    const view = await homeView(deps, { userId: "hub/Administrator", org: tenants.hub!.orgId, role: "owner", platform: true }, { since: START.toISOString() });
    return view.platform as unknown as { claude_spent_usd: number; not_charged: OnUs };
  };
  const kind = (o: OnUs, name: string) => o.kinds.find((k) => k.kind === name);
  /** Upstream's own summariser on this chat, with the model it picks; the model itself is a stand-in. */
  const summarise = async (stick: string): Promise<string[]> => {
    const used: string[] = [];
    const runtime = {
      describe: () => ({ ...handles.runtime.describe(), capabilities: { ...handles.runtime.describe().capabilities, compaction: true } }),
      run: async function* (req: { model: { provider: string; id: string }; onUsage?: (event: unknown) => Promise<void> }) {
        used.push(req.model.id);
        await req.onUsage?.({
          type: "usage", provider: req.model.provider, model: req.model.id, callId: randomUUID(), billing: "credits",
          inputTokens: 9_000, outputTokens: 600, totalTokens: 9_600, costUsd: 0.03,
        });
        yield { type: "done", text: "What was agreed." };
      },
    };
    await runAsSystem("not charged test: a summary", () =>
      compactHistory(
        { prisma: handles.prisma, runtime: runtime as never, jobs: handles.jobs, memoryProviders: handles.memoryProviders, resolveModel: handles.executor.resolveModel! },
        sticks[stick]!.threadId,
      ),
    );
    return used;
  };

  beforeAll(async () => {
    gateway = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url !== "/anthropic/v1/messages") {
          res.statusCode = 404;
          return res.end("{}");
        }
        const body = JSON.parse(raw) as { model: string; messages: Array<{ content: string }> };
        asked.push({ model: body.model, prompt: body.messages[0]!.content });
        res.end(JSON.stringify({ content: [{ type: "text", text: answer }], usage: { input_tokens: 400_000, output_tokens: 1_000 } }));
      });
    });
    await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
    const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-on-us-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    await writeFile(join(secrets, "gateway_key"), "gateway-key-for-tests");
    dataDir = await mkdtemp(join(tmpdir(), "sticks-on-us-data-"));
    process.env.STICKS_GATEWAY_URL = gatewayUrl;
    process.env.STICKS_SECRETS_DIR = secrets;
    handles = await startEngine({
      env: {
        STICKS_DATABASE_URL: uri.toString(),
        STICKS_SHARED_ENGINE: "1",
        STICKS_GATEWAY_URL: gatewayUrl,
        STICKS_AUTO_MODELS: "anthropic/claude-haiku-5-5,anthropic/claude-sonnet-5-5,anthropic/claude-opus-5-5",
      },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    await handles.sql(CREDIT_RUNS_TABLE_SQL);
    await handles.sql(CREDIT_RUNS_STICK_SQL);
    for (const [tenant, site] of [["hub", "platform.usesticks.com"], ["acme", "acme.usesticks.com"], ["globex", "globex.usesticks.com"]] as const) {
      tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY });
    }
    for (const [tenant, user, stick, model] of [["acme", "ann@acme.co", "Sam", null], ["globex", "gus@globex.co", "Thabo", STRONGEST]] as const) {
      const t = tenants[tenant]!;
      const userId = engineUserId(t, user);
      await openPulsarSession(handles.sql, { user, role: "owner", tenant, guest: false }, AUTH_SECRET, new Date(), {
        orgId: t.orgId, spaceId: t.spaceId, userId, userPrefix: t.userPrefix, platform: t.platform,
      });
      await hire(tenant, stick, userId, model);
    }
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => gateway.close(done));
    for (const [name, value] of [["STICKS_GATEWAY_URL", before.url], ["STICKS_SECRETS_DIR", before.dir]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("picking the model for a task is counted, in what the platform's owner sees as spent too", async () => {
    await say("Sam", "Write a proposal for the harbour tender and compare it with last year's");
    const chosen = await sticksModelChoosers.at(-1)!({ runId: "r1", threadId: sticks.Sam!.threadId, provider: "anthropic", id: CHEAPEST });
    expect(chosen).toBeUndefined();
    expect(asked.map((a) => a.model)).toEqual([CHEAPEST]);
    await settled();
    const all = await platform();
    expect(all.claude_spent_usd).toBeGreaterThan(0);
    expect(kind(all.not_charged, "model_choice")).toMatchObject({ calls: 1, usd: all.claude_spent_usd });
  });

  it("the second look before a risky step is counted", async () => {
    asked = [];
    answer = "NO, nobody asked for an email.";
    await ensurePluginDraftTable(handles.sql);
    await handles.sql(`INSERT INTO plugin_draft (name, status, body) VALUES ('email', 'approved', '{}') ON CONFLICT (name) DO UPDATE SET status = 'approved'`);
    const { id, threadId } = sticks.Sam!;
    const was = (await platform()).claude_spent_usd;
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ stick_id: id, thread_id: threadId, run_id: "r1", tool: "email_send", args: { to: "thandi@example.com", subject: "Quote", body: "Here it is." } }),
    });
    expect(asked.map((a) => a.prompt)).toEqual([expect.stringContaining("cannot be undone")]);
    // The step is held as before: counting the look changes nothing of it.
    expect(res.status).toBe(409);
    await settled();
    const all = await platform();
    expect(kind(all.not_charged, "second_look")).toMatchObject({ calls: 1 });
    expect(all.claude_spent_usd).toBeGreaterThan(was);
  });

  it("a chat's summary runs on the cheapest model, whatever its Stick is set to, and is counted", async () => {
    await say("Sam", "Keep it short, please");
    await say("Thabo", "Remember that we deliver on Fridays");
    const was = (await platform()).claude_spent_usd;
    expect(await summarise("Sam")).toEqual([CHEAPEST]);
    expect(await summarise("Thabo")).toEqual([CHEAPEST]);
    const all = await platform();
    expect(kind(all.not_charged, "chat_summary")).toEqual({ kind: "chat_summary", calls: 2, usd: 0.06 });
    expect(all.claude_spent_usd).toBeCloseTo(was + 0.06, 2);
  });

  it("each is kept with its own business, and never a word of it", async () => {
    asked = [];
    answer = "opus";
    await say("Thabo", "Draft the budget report for next year, step by step");
    // Thabo is set to a model of his own, so Auto isn't asked in life; the call here only shows whose it is.
    await sticksModelChoosers.at(-1)!({ runId: "r2", threadId: sticks.Thabo!.threadId, provider: "anthropic", id: CHEAPEST });
    await settled();
    const rows = (await handles.sql(`SELECT * FROM sticks_uncharged_calls ORDER BY kind, org_id`)) as Array<Record<string, unknown>>;
    expect(rows.map((r) => `${r.kind} ${Object.keys(tenants).find((t) => tenants[t]!.orgId === r.org_id)} ${r.calls}`).sort()).toEqual([
      "model_choice acme 1", "model_choice globex 1", "second_look acme 1",
    ]);
    expect(JSON.stringify(rows, (_, v) => (typeof v === "bigint" ? String(v) : v))).not.toMatch(/harbour|budget|thandi|r1|r2/);
  });

  it("no business is charged for any of it: only the platform's own figure moves", async () => {
    expect(await handles.sql(`SELECT run_id FROM sticks_credit_runs`)).toEqual([]);
    const deps = { prisma: handles.prisma, query: handles.sql, metered: true, asSystem: <T>(fn: () => Promise<T>) => runAsSystem("not charged test", fn) };
    const acme = await homeView(deps, { userId: sticks.Sam!.userId, org: tenants.acme!.orgId, role: "owner", platform: false }, { since: START.toISOString() });
    expect(acme.credits).toMatchObject({ total: 0 });
    expect(acme).not.toHaveProperty("platform");
  });

  it("says how much it is beside what the businesses used", async () => {
    const { threadId, spaceId, userId, id: botId } = sticks.Sam!;
    const task = await prisma.task.create({ data: { spaceId, botId, threadId, userId, status: "completed", prompt: "test" } });
    const run = await prisma.run.create({ data: { spaceId, botId, threadId, userId, status: "completed", taskId: task.id, trigger: "user", modelId: CHEAPEST } });
    const { not_charged: on } = await platform();
    expect(on.percent).toBeNull();
    // The businesses' own runs cost ten times as much.
    await handles.sql(`INSERT INTO sticks_credit_runs (run_id, block_micros, used_micros, stick_id) VALUES ($1, 1, $2, $3)`, [run.id, Math.round(on.usd * 10_000_000), botId]);
    expect((await platform()).not_charged.percent).toBeCloseTo(10, 0);
  });
});
