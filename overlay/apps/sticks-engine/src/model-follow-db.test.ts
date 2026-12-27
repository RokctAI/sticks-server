import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runContinueJob } from "../../../packages/adapter-kit/src/index.ts";
import { InMemoryRealtimeFanout, resolveDeploymentModel } from "../../../packages/adapters/src/index.ts";
import { deploymentBackups } from "../../../packages/adapters/src/models/model-roles.ts";
import { currentModelId, sticksModelVersions } from "../../../packages/adapters/src/models/sticks-model-versions.ts";
import { sticksModelChoosers } from "../../../packages/adapters/src/runs/assembly/run-assembly-capabilities.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import type { ModelFollower } from "./model-follow.js";
import { listModels, recentRuns, startModelFollower, tryModel } from "./model-follow-live.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickSetup } from "./stick-setup.js";
import { tenderAskStore } from "./tender-ask-store.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";
import { countUncharged, priceOf } from "./uncharged-calls.js";

// A newer model version takes over by itself (model-follow.ts, patch 0141), on a real Postgres, through the engine's own
// runs and model library. The provider is a stand-in that answers as Anthropic does: its list, its count of tokens, its
// answers and its price page. The new versions (sonnet 9.1 and opus 9.1, 9.2) are made up, so no catalogue knows them.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const AUTH_SECRET = "auth-secret-for-tests-" + "0141-0141-0141";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const RAY = "ray@usesticks.com";
const FAMILIES = "anthropic/haiku,anthropic/sonnet,anthropic/opus";
const HOUR = 60 * 60_000;

type Asked = { model: string; tools: string[]; text: string; effort?: string };

describe("a new model version", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let provider: Server;
  let gatewayUrl: string;
  let env: NodeJS.ProcessEnv;
  let follower: ModelFollower;
  let clock = Date.now();
  const before = { url: process.env.STICKS_GATEWAY_URL, dir: process.env.STICKS_SECRETS_DIR, backups: process.env.STICKS_BACKUP_MODELS, auto: process.env.STICKS_AUTO_MODELS };
  const asked: Asked[] = [];
  const broken = new Set<string>();
  const prices: Record<string, [number, number]> = { "Claude Sonnet 9.1": [1, 5], "Claude Opus 9.1": [40, 200] };
  const models = [["claude-haiku-5-5", "Claude Haiku 5.5"], ["claude-sonnet-5-5", "Claude Sonnet 5.5"], ["claude-opus-5-5", "Claude Opus 5.5"], ["claude-fable-9-9", "Claude Fable 9.9"]];
  let hub: Tenant;
  let sam: { id: string; threadId: string; spaceId: string; userId: string };
  let senior: typeof sam;

  const hire = async (name: string, spawnKey: string | null = null) => {
    const id = randomUUID();
    const userId = engineUserId(hub, RAY);
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "modelProvider", "modelId", "spawnKey", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'Works', '', '#A97EFE', $5, $6, $7, now(), now())`,
      [id, hub.spaceId, userId, name, spawnKey ? null : "anthropic", spawnKey ? null : "claude-sonnet-5-5", spawnKey],
    );
    await ensureStickSetup(handles.sql, { id, spaceId: hub.spaceId, userId });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: id } });
    return { id, threadId: thread.id, spaceId: hub.spaceId, userId };
  };

  /** One answer, streamed the way the provider does it. */
  const stream = (res: ServerResponse, model: string, block: { text: string } | { tool: string; input: unknown }) => {
    const send = (event: string, data: Record<string, unknown>) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    res.setHeader("content-type", "text/event-stream");
    send("message_start", { message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    if ("tool" in block) {
      send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${randomBytes(6).toString("hex")}`, name: block.tool, input: {} } });
      send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    } else {
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: block.text } });
    }
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: "tool" in block ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 100 } });
    send("message_stop", {});
    res.end();
  };

  const page = () => {
    const row = (name: string, input: number, output: number, read: number) => `| ${name} | $${input} / MTok | $${input * 1.25} / MTok | $${input * 2} / MTok | $${read} / MTok | $${output} / MTok |`;
    return ["| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |", "| --- | --- | --- | --- | --- | --- |",
      row("Claude Opus 5.5", 4, 20, 0.2), row("Claude Sonnet 5.5", 2, 10, 0.1), ...Object.entries(prices).map(([name, [i, o]]) => row(name, i, o, i / 10))].join("\n");
  };
  const fetchFn: typeof fetch = async (url, init) => (String(url).endsWith("pricing.md") ? new Response(page()) : fetch(url, init));

  const store = () => tenderAskStore({ prisma: handles.prisma, realtime: new InMemoryRealtimeFanout(), enqueue: (id) => handles.jobs.enqueue(runContinueJob(id)).then(() => undefined) });
  const sys = <T>(fn: () => Promise<T>) => runAsSystem("model version test", fn);
  const follow = async () => {
    const s = store();
    follower = (await startModelFollower({
      query: handles.sql, env, fetchFn, baseFor: (p) => `${gatewayUrl}/${p}`, headersFor: () => ({ "x-api-key": "gateway-key-for-tests" }),
      postNote: (lead, text) => sys(() => s.postNote(lead, text)), postAsk: (lead, text, detail, card) => sys(() => s.postAsk(lead, text, detail, undefined, card)),
      closeAsk: (a) => sys(() => s.closeAsk(a)), withdrawAsk: (a) => sys(() => s.withdrawAsk(a)), answered: countUncharged(handles.sql, "version_test"), log: () => {},
      now: () => new Date(clock),
    }))!;
    return follower;
  };
  const chat = async (who: typeof sam) =>
    (await prisma.message.findMany({ where: { threadId: who.threadId }, orderBy: { seq: "asc" } })).flatMap((m) => m.blocks as unknown as Array<{ kind: string; text?: string; detail?: string; status?: string; answer?: string; actions?: Array<{ id: string }> }>);
  /** A turn of Sam's, from the queue to its end. */
  const work = async (prompt: string) => {
    const since = new Date();
    await sys(() => store().startStick({ id: sam.id, spaceId: sam.spaceId, userId: sam.userId }, prompt, true));
    for (let i = 0; i < 600; i++) {
      const run = await prisma.run.findFirst({ where: { botId: sam.id, createdAt: { gte: since } }, orderBy: { createdAt: "desc" } });
      if (run && ["completed", "failed", "cancelled"].includes(run.status)) return run;
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error("the run did not end");
  };

  beforeAll(async () => {
    provider = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const url = req.url ?? "";
        const json = (body: unknown, status = 200) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
        if (url.startsWith("/anthropic/v1/models")) {
          return json({ data: models.map(([id, display_name]) => ({ type: "model", id, display_name, created_at: "2026-12-01T00:00:00Z", lifecycle: "active", line: id!.split("-")[1], max_input_tokens: 1_000_000, max_tokens: 128_000 })), has_more: false });
        }
        if (url === "/anthropic/v1/messages/count_tokens") return json({ input_tokens: 900 });
        if (!url.startsWith("/anthropic/v1/messages")) return json({}, 404);
        const body = JSON.parse(raw) as { model: string; stream?: boolean; tools?: Array<{ name: string }>; messages: unknown[]; output_config?: { effort?: string } };
        const text = JSON.stringify(body.messages);
        const tools = (body.tools ?? []).map((t) => t.name);
        asked.push({ model: body.model, tools, text, ...(body.output_config?.effort ? { effort: body.output_config.effort } : {}) });
        if (broken.has(body.model)) return json({ type: "error", error: { type: "invalid_request_error", message: "this setting is not supported on this model" } }, 400);
        if (!body.stream) return json({ content: [{ type: "text", text: "haiku" }], usage: { input_tokens: 10, output_tokens: 1 } });
        if (tools.includes("read_label") && !text.includes("tool_result")) return stream(res, body.model, { tool: "read_label", input: { box: "blue" } });
        return stream(res, body.model, { text: tools.includes("read_label") ? "The code is K7-4192 and the picture is red." : "Done, it is on your list." });
      });
    });
    await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
    gatewayUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-versions-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "gateway_key"), "gateway-key-for-tests");
    dataDir = await mkdtemp(join(tmpdir(), "sticks-versions-data-"));
    process.env.STICKS_GATEWAY_URL = gatewayUrl;
    process.env.STICKS_SECRETS_DIR = secrets;
    process.env.STICKS_BACKUP_MODELS = "anthropic/opus,anthropic/claude-sonnet-5-5";
    process.env.STICKS_AUTO_MODELS = FAMILIES;
    env = {
      STICKS_DATABASE_URL: uri.toString(), STICKS_GATEWAY_URL: gatewayUrl, STICKS_AUTO_MODELS: FAMILIES, STICKS_BACKUP_MODELS: process.env.STICKS_BACKUP_MODELS,
      STICKS_MODEL_LOOK: "off", HUB_ADMIN_EMAIL: RAY,
    };
    handles = await startEngine({
      env, secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "pi", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    hub = await registerTenant(handles.sql, { tenant: "hub", site: "platform.usesticks.com", company: "hub", publicKey: PUBLIC_KEY });
    await openPulsarSession(handles.sql, { user: RAY, role: "owner", tenant: "hub", guest: false }, AUTH_SECRET, new Date(), {
      orgId: hub.orgId, spaceId: hub.spaceId, userId: engineUserId(hub, RAY), userPrefix: hub.userPrefix, platform: hub.platform,
    });
    sam = await hire("Sam");
    senior = await hire("Ethan", SENIOR_CHIEF_SPAWN_KEY);
    await follow();
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => provider.close(done));
    delete sticksModelVersions.current;
    sticksModelVersions.added = new Map();
    sticksModelVersions.revision += 1;
    for (const [name, value] of [["STICKS_GATEWAY_URL", before.url], ["STICKS_SECRETS_DIR", before.dir], ["STICKS_BACKUP_MODELS", before.backups], ["STICKS_AUTO_MODELS", before.auto]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("nothing newer: everything runs as before", async () => {
    expect(await listModels({ baseFor: () => `${gatewayUrl}/anthropic`, headersFor: () => ({}) }, "anthropic")).toHaveLength(4);
    expect(await follower.look()).toBe(0);
    expect(asked).toEqual([]);
    // Auto starts on the cheapest family's version of now (patch 0140).
    expect(resolveDeploymentModel().model).toBe("claude-haiku-5-5");
    expect(await chat(senior)).toEqual([]);
    const run = await work("Add milk to my list");
    expect(run).toMatchObject({ status: "completed", modelProvider: "anthropic", modelId: "claude-sonnet-5-5" });
    // A run is watched as the provider's own names have it.
    expect(await recentRuns(handles.sql, "anthropic", "claude-sonnet-5-5", new Date(Date.now() - HOUR))).toEqual({ mine: { runs: 1, trouble: 0 }, others: { runs: 0, trouble: 0 } });
  }, 120_000);

  it("a cheaper one passes its test and takes over: the next run is on it, at its own price", async () => {
    asked.length = 0;
    models.push(["claude-sonnet-9-1", "Claude Sonnet 9.1"]);
    expect(await follower.look()).toBe(1);
    // A tool, then its answer and the picture, with less and more thinking.
    expect(asked.map((a) => a.model)).toEqual(["claude-sonnet-9-1", "claude-sonnet-9-1"]);
    // The second effort goes as a message of its own, as the library has it in a chat.
    expect(asked[0]).toMatchObject({ effort: "low", text: expect.not.stringContaining('"high"') });
    expect(asked[1]!.text).toContain('"high"');
    expect(asked[1]!.text).toMatch(/K7-4192.*image\/png/);
    expect((await chat(senior)).map((b) => b.text)).toEqual([expect.stringContaining("Claude Sonnet 9.1 instead of Claude Sonnet 5.5, which costs less")]);

    expect(priceOf("anthropic", "claude-sonnet-9-1")).toEqual({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });
    const run = await work("Add bread to my list");
    expect(run).toMatchObject({ status: "completed", modelId: "claude-sonnet-9-1" });
    const used = await prisma.usageRecord.findMany({ where: { runId: run.id, operationKind: "answer" } });
    expect(used.length).toBeGreaterThan(0);
    // 1,000 tokens in at $1 and 100 out at $5 for a million, from the first call.
    for (const u of used) expect(u).toMatchObject({ model: "claude-sonnet-9-1", costUsd: expect.closeTo(0.0015, 6) });
    // The Stick itself stays saved as it was: the app knows it by that name.
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: sam.id } })).modelId).toBe("claude-sonnet-5-5");
    // Background work of the same Stick too; an entry with a version stays exactly that.
    expect((await sys(() => handles.executor.resolveModel!({ userId: sam.userId, spaceId: sam.spaceId, botId: sam.id }))).id).toBe("claude-sonnet-9-1");
    expect(deploymentBackups(undefined, "anthropic", "claude-haiku-5-5")).toEqual([{ provider: "anthropic", modelId: "claude-opus-5-5" }, { provider: "anthropic", modelId: "claude-sonnet-5-5" }]);
    // The test is counted with the other work no credit is taken for.
    await new Promise((done) => setTimeout(done, 300));
    expect(await handles.sql(`SELECT SUM(calls)::int AS calls, SUM(used_micros) > 0 AS cost FROM sticks_uncharged_calls WHERE kind = 'version_test'`)).toEqual([{ calls: 2, cost: true }]);
  }, 120_000);

  it("a dearer one waits on a card for the platform's owner, and moves on the yes", async () => {
    asked.length = 0;
    models.push(["claude-opus-9-1", "Claude Opus 9.1"]);
    expect(await follower.look()).toBe(0);
    await follower.look();
    const cards = (await chat(senior)).filter((b) => b.kind === "ask");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ status: "pending", detail: expect.stringContaining("$40 in and $200 out"), actions: [{ id: "up" }, { id: "stay" }] });
    expect(asked).toEqual([]);
    expect(currentModelId("anthropic", "opus")).toBe("claude-opus-5-5");
    // A new start keeps the question.
    await follow();
    await follower.look();
    expect((await chat(senior)).filter((b) => b.kind === "ask")).toHaveLength(1);
    const card = await prisma.run.findFirstOrThrow({ where: { botId: senior.id, status: "waiting_input" } });
    const message = await prisma.message.findFirstOrThrow({ where: { runId: card.id } });
    expect(await follower.answer({ runId: card.id, messageId: message.id, answeredByUserId: senior.userId, answer: "up" })).toBe(true);
    await follower.watch();
    expect(currentModelId("anthropic", "opus")).toBe("claude-opus-9-1");
    expect((await chat(senior)).find((b) => b.kind === "ask")).toMatchObject({ status: "answered", answer: "up" });
    // Auto takes its strongest from there too.
    expect(await sticksModelChoosers.at(-1)!({ runId: "x", threadId: sam.threadId, provider: "anthropic", id: "claude-opus-9-1" })).toBeUndefined();
  }, 120_000);

  it("one that breaks after it took over: everything goes back, and the next turn is answered", async () => {
    broken.add("claude-sonnet-9-1");
    asked.length = 0;
    const run = await work("Add eggs to my list");
    expect(asked.some((a) => a.model === "claude-sonnet-9-1")).toBe(true);
    expect(run).toMatchObject({ status: "failed", modelId: "claude-sonnet-9-1" });
    const seen = () => recentRuns(handles.sql, "anthropic", "claude-sonnet-9-1", new Date(Date.now() - HOUR));
    expect((await seen()).mine).toEqual({ runs: 2, trouble: 1 });
    // One that a backup model had to help out counts too; one without credit doesn't.
    const [fine] = await prisma.run.findMany({ where: { botId: sam.id, modelId: "claude-sonnet-9-1", status: "completed" } });
    const helped = await prisma.usageRecord.create({ data: { spaceId: sam.spaceId, userId: sam.userId, runId: fine!.id, provider: "anthropic", model: "claude-opus-5-5" } });
    expect((await seen()).mine).toEqual({ runs: 2, trouble: 2 });
    await prisma.usageRecord.delete({ where: { id: helped.id } });
    await prisma.run.update({ where: { id: run.id }, data: { error: "Your credit balance is too low to access the Anthropic API" } });
    expect((await seen()).mine).toEqual({ runs: 1, trouble: 0 });
    await prisma.run.update({ where: { id: run.id }, data: { error: run.error } });
    expect(await follower.watch()).toBe(1);
    expect(currentModelId("anthropic", "claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect((await chat(senior)).at(-1)!.text).toContain("back on Claude Sonnet 5.5");
    expect(await work("Add salt to my list")).toMatchObject({ status: "completed", modelId: "claude-sonnet-5-5" });
    // It doesn't come straight back, also after a new start.
    await follow();
    expect(await follower.look()).toBe(0);
    expect(currentModelId("anthropic", "sonnet")).toBe("claude-sonnet-5-5");
  }, 120_000);
});

describe("the test of a version", () => {
  const says = (...replies: Array<string | { box: string } | Error | { error: string }>) => {
    let n = 0;
    return async () => {
      const r = replies[Math.min(n++, replies.length - 1)]!;
      if (r instanceof Error) throw r;
      if (typeof r === "string") return { role: "assistant" as const, content: [{ type: "text", text: r }], stopReason: "stop" };
      if ("error" in r) return { role: "assistant" as const, content: [], stopReason: "error", errorMessage: r.error };
      return { role: "assistant" as const, content: [{ type: "toolCall", id: "t1", name: "read_label", arguments: r }], stopReason: "toolUse" };
    };
  };
  const blue = { box: "blue" };
  it("passes, fails for its own doing after a second go, or says nothing when nothing can be said", async () => {
    expect(await tryModel(says(blue, "K7-4192, red"), true)).toEqual({ kind: "ok" });
    expect(await tryModel(says(blue, "K7-4192"), false)).toEqual({ kind: "ok" });
    expect(await tryModel(says("It is K7", blue, "K7-4192, red"), true)).toEqual({ kind: "ok" });
    expect(await tryModel(says("It is K7"), true)).toMatchObject({ kind: "failed", why: expect.stringContaining("tool") });
    expect(await tryModel(says(blue, "K7-4192, a dark circle", blue, "K7-4192, no idea"), true)).toMatchObject({ kind: "failed", why: expect.stringContaining("picture") });
    expect(await tryModel(says({ error: "400 thinking.type: disabled is not supported" }), true)).toMatchObject({ kind: "failed", why: expect.stringContaining("refused") });
    for (const busy of ["529 Overloaded", "429 rate limited", "Request timed out", "400 Your credit balance is too low to access the Anthropic API", ""]) expect(await tryModel(says({ error: busy }), true)).toEqual({ kind: "later" });
    expect(await tryModel(says(new Error("fetch failed")), true)).toEqual({ kind: "later" });
  });
});
