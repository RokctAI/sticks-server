import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runAutoReviewJudge } from "../../../packages/adapters/src/approvals/auto-review.ts";
import { createPageRevisions } from "../../../packages/adapters/src/pages/page-revision.ts";
import { sticksCallObservers } from "../../../packages/adapters/src/runs/turn/run-model.ts";
import { PiAgentRuntime } from "../../../packages/adapters/src/runtime/pi/pi-runtime.ts";
import { AI_DISCLOSURE_VERSION } from "../../../packages/contracts/src/index.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { runFinishedHooks } from "../../../packages/db/src/threads/events.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { createSpeechSummarizer } from "../../api/src/calls/speech-summary.js";
import { createMeetingAnswers } from "../../api/src/meetings/meeting-answers.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { CREDIT_PAUSED_TABLE_SQL } from "./pulsar-credits.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// The small model calls beside the chat runs (agent queue item 1018), on a real Postgres and a shared engine with two
// businesses. Upstream's own code makes each call, through its own runtime, and the engine's own observer counts it. Two
// things are stand-ins: Pulsar, which knows the businesses by their address, and the model's answers. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1018";
const AUTH_SECRET = "auth-secret-for-tests-" + "1018-1018-1018";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const ACME = "acme.usesticks.com";
const GLOBEX = "globex.usesticks.com";
const PAGE = (word: string) => `export default function App() {\n  return <Page title="Prices"><Text>${word}</Text></Page>;\n}\n`;

type Asked = { site: string; path: string; run: string; stick?: string; used?: number };

describe("the small model calls beside a chat run, on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  const tenants: Record<string, Tenant> = {};
  /** The businesses that have no credits left, by address. */
  const empty = new Set<string>();
  let asked: Asked[] = [];
  /** What the model answers next. */
  let answer = "";
  const sticks: Record<string, { id: string; threadId: string; spaceId: string; userId: string }> = {};

  const runtime = new PiAgentRuntime({
    modelFetch: async () =>
      new Response(
        `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  const connection = { baseUrl: "http://127.0.0.1:9/v1", allowPrivateEndpoint: true, contextWindow: 128_000, maxTokens: 1024 };
  /** The model as the engine resolves it for a person: with the engine's own observer on it. */
  const resolveModel = async (scope: { userId: string; spaceId: string; botId: string }) => ({
    provider: "openai-compatible", id: "fixture", ...connection, callObserver: sticksCallObservers[0]!({ userId: scope.userId, spaceId: scope.spaceId })!,
  });

  const hire = async (tenant: string, name: string, user: string) => {
    const t = tenants[tenant]!;
    const userId = engineUserId(t, user);
    await openPulsarSession(handles.sql, { user, role: "owner", tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId, userPrefix: t.userPrefix, platform: t.platform,
    });
    const id = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'Works', '', '#A97EFE', now(), now())`,
      [id, t.spaceId, userId, name],
    );
    await ensureStickSetup(handles.sql, { id, spaceId: t.spaceId, userId });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: id } });
    sticks[name] = { id, threadId: thread.id, spaceId: t.spaceId, userId };
  };
  const startRun = async (stick: string) => {
    const { id: botId, threadId, spaceId, userId } = sticks[stick]!;
    const task = await prisma.task.create({ data: { spaceId, botId, threadId, userId, status: "running", prompt: "test" } });
    return (await prisma.run.create({ data: { spaceId, botId, threadId, userId, status: "running", taskId: task.id, trigger: "user" } })).id;
  };
  const endRun = async (stick: string, runId: string) => {
    const { id: botId, threadId, spaceId } = sticks[stick]!;
    for (const hook of runFinishedHooks) await Promise.resolve(hook({ runId, outcome: "completed", spaceId, threadId, botId })).catch(() => undefined);
  };
  /** Upstream's check of an action, for a run of this Stick. */
  const checkAction = async (stick: string, runId: string) => {
    const s = sticks[stick]!;
    const model = await resolveModel({ ...s, botId: s.id });
    return runAutoReviewJudge({
      runtime, checker: { provider: model.provider, model: model.id }, ...connection, callObserver: model.callObserver,
      runId, spaceId: s.spaceId, userId: s.userId, botId: s.id, threadId: s.threadId, prompt: "May it send this?",
    });
  };
  const money = () => asked.filter((a) => a.path === "/credits/reserve" || a.path === "/credits/settle").map((a) => `${a.site} ${a.path}`);
  const actor = (stick: string) => ({ userId: sticks[stick]!.userId, spaceId: sticks[stick]!.spaceId }) as never;
  const open = async () => (await handles.sql(`SELECT run_id FROM sticks_credit_runs WHERE settled_at IS NULL`, [])) as unknown[];

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const site = String(req.headers["x-sticks-site"]);
        const body = JSON.parse(raw || "{}") as { run?: string; stick?: string; used_micros?: number };
        asked.push({ site, path: String(req.url), run: String(body.run), ...(body.stick ? { stick: body.stick } : {}), ...(body.used_micros === undefined ? {} : { used: body.used_micros }) });
        const out: Record<string, unknown> =
          req.url === "/credits/balance"
            ? { ok: true, balance_micros: 5_000_000, used_percent: 14, low: false }
            : req.url === "/credits/settle"
              ? { ok: true }
              : empty.has(site)
                ? { ok: false, reason: "tenant_credits_exhausted" }
                : { ok: true, block_micros: 500_000 };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-small-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-small-data-"));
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
    await hire("acme", "Sam", "ann@acme.co");
    await hire("globex", "Thabo", "gus@globex.co");
  }, 600_000);

  beforeEach(() => {
    asked = [];
    empty.clear();
  });

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("the check of an action answers, and is paid with its chat run by the run's own business", async () => {
    answer = '{"decision":"pass","reason":"You asked for this."}';
    const runId = await startRun("Sam");
    expect(await checkAction("Sam", runId)).toMatchObject({ decision: "pass" });
    await endRun("Sam", runId);
    expect(money()).toEqual([`${ACME} /credits/reserve`, `${ACME} /credits/settle`]);
    expect(asked.find((a) => a.path === "/credits/reserve")).toMatchObject({ run: runId, stick: sticks.Sam!.id });
    expect(asked.find((a) => a.path === "/credits/settle")?.used).toBeGreaterThan(0);
    expect(await open()).toEqual([]);
  });

  it("with no credits left the check gives no answer, so the person is asked, and its run isn't paused for that", async () => {
    empty.add(ACME);
    const runId = await startRun("Sam");
    expect(await checkAction("Sam", runId)).toMatchObject({ decision: "error" });
    await endRun("Sam", runId);
    await handles.sql(CREDIT_PAUSED_TABLE_SQL, []);
    expect(await handles.sql(`SELECT bot_id FROM sticks_credit_paused`, [])).toEqual([]);
  });

  it("a question about a meeting is answered and paid by the business of the Stick that was asked", async () => {
    answer = '{"answer":"On Friday."}';
    const ask = createMeetingAnswers({ prisma, runtime, resolveModel, offline: false });
    expect(await ask(actor("Thabo"), sticks.Thabo!.id, [{ speaker: "Kim", startMs: 0, text: "It is due on Friday." }], "When is it due?")).toBe("On Friday.");
    expect(money()).toEqual([`${GLOBEX} /credits/reserve`, `${GLOBEX} /credits/settle`]);
    expect(asked.find((a) => a.path === "/credits/reserve")).toMatchObject({ run: expect.stringMatching(/^meeting-answer:/), stick: sticks.Thabo!.id });
    expect(await open()).toEqual([]);
  });

  it("the spoken summary of a long reply comes, and without credits the reply is read in full", async () => {
    answer = "Three orders are late.";
    const summarise = createSpeechSummarizer({ prisma, runtime, resolveModel });
    expect(await summarise(actor("Sam"), sticks.Sam!.id, "A long reply. ".repeat(80))).toBe("Three orders are late.");
    expect(money()).toEqual([`${ACME} /credits/reserve`, `${ACME} /credits/settle`]);
    empty.add(ACME);
    expect(await summarise(actor("Sam"), sticks.Sam!.id, "Another long reply. ".repeat(80))).toBeNull();
    expect(await open()).toEqual([]);
  });

  it("a change that somebody asks for on a page is made and paid by the page's business", async () => {
    answer = PAGE("R20");
    const { id: botId, spaceId, userId } = sticks.Thabo!;
    const page = await prisma.page.create({ data: { spaceId, userId, botId, title: "Prices" } });
    await prisma.pageVersion.create({ data: { pageId: page.id, version: 1, title: "Prices", source: PAGE("R10"), code: "" } });
    const comment = await prisma.pageComment.create({ data: { pageId: page.id, authorId: userId, version: 1, section: "Prices", body: "It is R20 now." } });
    const revisions = createPageRevisions({
      prisma, runtime, resolveModel,
      jobs: { enqueue: async () => undefined, cancel: async () => undefined } as never,
      events: { publish: async () => undefined } as never,
    });
    const recipient = await revisions.recipient(page.id, { spaceId, userId, botId });
    await prisma.aiDataConsent.create({ data: { userId, spaceId, recipientKey: recipient!.key, version: AI_DISCLOSURE_VERSION } });
    const request = await prisma.pageRevisionRequest.create({ data: { commentId: comment.id, requesterId: userId, consentSpaceId: spaceId } });
    await revisions.work(request.id);
    expect(await prisma.pageRevisionRequest.findUniqueOrThrow({ where: { id: request.id }, select: { status: true, draftSource: true } })).toEqual({ status: "ready", draftSource: PAGE("R20").trim() });
    expect(money()).toEqual([`${GLOBEX} /credits/reserve`, `${GLOBEX} /credits/settle`]);
    expect(asked.find((a) => a.path === "/credits/reserve")).toMatchObject({ run: expect.stringMatching(/^page-revision:/), stick: botId });
    expect(await open()).toEqual([]);
  });
});
