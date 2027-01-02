import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { sticksCallObservers } from "../../../packages/adapters/src/runs/turn/run-model.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import type { AskedRun } from "./asker.js";
import { DutyStore } from "./duty.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { sessionTokenFrom } from "./pulsar-session.js";
import { jobCredits, RoomJobCredits, STOPPED_NOTE } from "./room-job-credits.js";
import { LIMITED_JOB_PATH, ROOM_JOB_PATH } from "./room-jobs.js";
import { startedFrom } from "./run-from.js";
import type { NodeEnv } from "./serve.js";
import { ensureStickAccounts } from "./stick-account-ensure.js";
import { registerTenant } from "./tenants.js";

// A job from another business stops at its credits and asks (Ray 2027-01-02: "Yes limit per job"), on a real Postgres with the
// engine's own tables, route, model-call look and answer path. A stand-in plays Pulsar. All people and businesses are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1310";
const AUTH_SECRET = "auth-secret-for-tests-" + "1310-1310-1310";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const OWNER = "lindiwe@studio.example";
const SITE = "studio.usesticks.com";

describe("a job's limit, as Pulsar names it", () => {
  it("is never none", () => {
    expect([100, 500, 0, -5, 1.5, "200", null, undefined, 1e9].map(jobCredits)).toEqual([100, 500, 200, 200, 200, 200, 200, 200, 200]);
  });
});

describe("a job from another business stops at its credits and asks", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  let owner: { bearer: string; userId: string };
  let org: string;
  const sticks: Record<string, string> = {};
  let told: Array<Record<string, unknown>> = [];

  const signIn = async () => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant: "studio", user: OWNER, role: "Sticks Owner", exp: now + 300 }, { privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: SITE }, nowSeconds: now, nonce: "n1" });
    const front = pulsarFront(handles.app, { query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: {} });
    const res = await front.fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization: `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}` } }), {} as NodeEnv);
    const bearer = ((await res.json()) as { token: string }).token;
    const raw = sessionTokenFrom(new Headers({ authorization: `Bearer ${bearer}` }))!;
    const [row] = (await handles.sql(`SELECT "userId" FROM session WHERE token = $1`, [raw])) as Array<{ userId: string }>;
    return { bearer, userId: row!.userId };
  };
  const hire = async (name: string, description: string) => {
    const res = await handles.app.request("/rpc/bots/create", { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${owner.bearer}` }, body: JSON.stringify({ json: { name, description, instructions: `You are ${name}.` } }) });
    sticks[name] = ((await res.json()) as { json: { id: string } }).json.id;
  };
  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await handles.app.request(path, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ENGINE_SECRET}` }, body: JSON.stringify(body) });
    return (await res.json()) as Record<string, unknown>;
  };
  const give = (job: string, more: Record<string, unknown> = {}, path = LIMITED_JOB_PATH) => post(path, { site: SITE, job, try: 1, user: OWNER, task: "Draft two posts.", title: "Posts for the week", credits: 100, ...more });
  const runsOf = async (job: string) => {
    const ids = ((await handles.sql(`SELECT run_id AS id FROM sticks_room_job_runs WHERE job = $1`, [job])) as Array<{ id: string }>).map((r) => r.id);
    return (await prisma.run.findMany({ where: { id: { in: ids } }, include: { task: true }, orderBy: { createdAt: "asc" } })).map((r) => ({ id: r.id, prompt: r.task.prompt }));
  };
  const row = async (job: string) => ((await handles.sql(`SELECT * FROM sticks_room_jobs WHERE job = $1`, [job])) as Array<Record<string, unknown>>)[0]!;
  const makeRun = async (stick: string, trigger: string, more: Record<string, unknown> = {}) => {
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: sticks[stick]! }, include: { thread: true } });
    const at = { spaceId: bot.spaceId, botId: bot.id, threadId: bot.thread!.id, userId: owner.userId, status: "running" };
    const task = await prisma.task.create({ data: { ...at, prompt: "x" } as never });
    return (await prisma.run.create({ data: { ...at, trigger, taskId: task.id, ...more } as never })).id;
  };
  const spend = async (runId: string, credits: number) => {
    const run = await prisma.run.findUniqueOrThrow({ where: { id: runId } });
    await prisma.usageRecord.create({ data: { spaceId: run.spaceId, botId: run.botId, userId: run.userId, runId, provider: "p", model: "m", inputTokens: 1, outputTokens: 1, costUsd: credits / 100 } as never });
  };
  const answer = async (job: string, words: string) => {
    const r = await row(job);
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: sticks.chief! } });
    for (const hook of askAnswerHooks) if (await hook({ spaceId: bot.spaceId, runId: r.limit_run_id, messageId: r.limit_message_id, answeredByUserId: owner.userId, answer: words } as never)) return true;
    return false;
  };
  const chat = async () => (await prisma.message.findMany({ where: { thread: { botId: sticks.chief! } }, orderBy: { seq: "asc" } })).map((m) => JSON.stringify(m.blocks)).join("\n");

  /** The same counting with cards and starts that are only noted. woken: a run that a Stick's message woke, and the run that wrote it. */
  const counting = (woken: Record<string, string> = {}) => {
    const cards: string[] = [];
    const jobs = new RoomJobCredits({
      query: handles.sql,
      asker: {
        run: async (id) => {
          const run = (await prisma.run.findUnique({ where: { id }, select: { id: true, botId: true, spaceId: true, userId: true, trigger: true, sourceMessageId: true, delegatedFromRunId: true, routineId: true } })) as AskedRun | null;
          return run && woken[id] ? { ...run, sourceMessageId: id } : run;
        },
        senderRunOf: async (message) => woken[message],
        startedFrom: (id) => startedFrom(handles.sql, id),
      },
      isAdmin: async () => false,
      postAsk: async (_stick, text) => (cards.push(text), { runId: "r", messageId: "m" }),
      postNote: async () => undefined, closeAsk: async () => undefined, startStick: async () => undefined, tell: async () => undefined,
      keepBrief: async () => "t", brief: async () => undefined,
    });
    return { jobs, cards };
  };

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { stick?: string; cmd?: string; payload?: Record<string, unknown> };
        let out: unknown = { ok: false, reason: "not_found" };
        if (req.url === "/sticks/account") out = { ok: true, user: `${body.stick}@sticks.local`, token: `stk_${body.stick}` };
        else if (body.cmd === "api.rooms.job_waits") out = (told.push(body.payload ?? {}), { message: { job: body.payload?.job } });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const port = String((pulsar.address() as AddressInfo).port);
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-room-credits-secrets-"));
    for (const [name, value] of Object.entries({ db_password: password, content_key: randomBytes(32).toString("base64"), engine_secret: ENGINE_SECRET })) await writeFile(join(secrets, name), value);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-room-credits-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example", STICKS_SHARED_ENGINE: "1", STICKS_PULSAR_URL: `http://127.0.0.1:${port}`, STICKS_PULSAR_WEB_PORT: port },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    await registerTenant(handles.sql, { tenant: "studio", site: SITE, company: "studio", publicKey: publicRaw });
    await setTenantPulsar(handles.sql, "studio", `http://127.0.0.1:${port}`);
    owner = await signIn();
    await handles.sql(`DELETE FROM bots WHERE "spawnKey" LIKE 'chief-of-staff:%'`);
    await hire("chief", "Chief of Staff");
    await hire("marketer", "Marketer");
    await ensureStickAccounts(handles.sql, ENGINE_SECRET);
    await new DutyStore(handles.sql).ensure();
    const res = await handles.app.request("/internal/duty", { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${owner.bearer}` }, body: JSON.stringify({ stick_id: sticks.chief, always_on: true }) });
    expect(res.status, await res.text()).toBe(200);
    org = ((await handles.sql(`SELECT org_id FROM sticks_tenants WHERE tenant = 'studio'`)) as Array<{ org_id: string }>)[0]!.org_id;
  }, 900_000);
  beforeEach(() => void (told = []));
  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    for (const d of [secrets, dataDir]) if (d) await rm(d, { recursive: true, force: true });
  });

  it("through the engine: it starts with its limit, stops at it, asks once, and goes on only on a yes", async () => {
    expect(await give("j1")).toEqual({ status: "woken" });
    expect(await row("j1")).toMatchObject({ bot_id: sticks.chief, credits: 100, state: "working", title: "Posts for the week" });
    // What the brief says is nowhere in plain words.
    expect(JSON.stringify(await handles.sql(`SELECT prompt FROM tasks WHERE id = $1`, [(await row("j1")).task_id]))).not.toContain("Draft two posts");
    const [first] = await runsOf("j1");
    expect(first!.prompt).toMatch(/Draft two posts[\s\S]*about 100 AI credits/);
    await spend(first!.id, 120);
    const look = sticksCallObservers[0]!({ userId: owner.userId, spaceId: "s" })!;
    for (let i = 0; i < 2; i++) await expect(look.beforeCall({ runId: first!.id } as never)).rejects.toThrow(/this job used the credits/);
    expect(await row("j1")).toMatchObject({ state: "limit" });
    expect((await chat()).match(/I've used 120 credits on the job/g)).toHaveLength(1);
    expect(told).toEqual([{ job: "j1", used: 120 }]);
    expect(await answer("j1", "go_on")).toBe(true);
    expect(await row("j1")).toMatchObject({ state: "working", credits: 220 });
    const runs = await runsOf("j1");
    expect(runs).toHaveLength(2);
    expect(runs[1]!.prompt).toMatch(/about 100 credits more[\s\S]*Draft two posts/);
    expect(told.at(-1)).toEqual({ job: "j1", used: 0 });
  }, 120_000);

  it("a no stops it, and nothing starts again", async () => {
    await give("j2", {}, ROOM_JOB_PATH); // one the owner sent has the same limit
    const [first] = await runsOf("j2");
    await spend(first!.id, 100);
    await expect(sticksCallObservers[0]!({ userId: owner.userId, spaceId: "s" })!.beforeCall({ runId: first!.id } as never)).rejects.toThrow();
    expect(await answer("j2", "stop")).toBe(true);
    expect(await row("j2")).toMatchObject({ state: "stopped", credits: 100 });
    expect(await runsOf("j2")).toHaveLength(1);
    expect(await chat()).toContain(STOPPED_NOTE);
  }, 120_000);

  it("counts the whole team's work, and nothing a person asked for meanwhile", async () => {
    await give("j3");
    const [first] = await runsOf("j3");
    const mate = await makeRun("marketer", "bot_message");
    const asked = await makeRun("marketer", "user");
    const helper = await makeRun("marketer", "helper", { delegatedFromRunId: first!.id });
    const { jobs, cards } = counting({ [mate]: first!.id });
    for (const id of [first!.id, mate, helper, asked]) await jobs.beforeCall(id);
    expect((await runsOf("j3")).map((r) => r.id).sort()).toEqual([first!.id, mate, helper].sort());
    await spend(asked, 5_000);
    await spend(mate, 50);
    await spend(helper, 35);
    await jobs.beforeCall(mate);
    expect(jobs.steer({ runId: mate })).toMatch(/nearly used/);
    expect(jobs.steer({ runId: mate })).toBeUndefined();
    await spend(first!.id, 20);
    // Each run that was at work gets a few calls to say where it got to; a new one gets none.
    for (let i = 0; i < 3; i++) await jobs.beforeCall(mate);
    expect(jobs.steer({ runId: mate })).toMatch(/has used the credits/);
    await expect(jobs.beforeCall(mate)).rejects.toMatchObject({ sticksTerminal: true });
    await expect(jobs.beforeCall(await makeRun("marketer", "helper", { delegatedFromRunId: mate }))).rejects.toMatchObject({ sticksTerminal: true });
    await jobs.beforeCall(asked);
    expect(cards).toEqual(['I\'ve used 105 credits on the job "Posts for the week". Should I go on?']);
  }, 120_000);

  it("handed in, its card goes; a change that comes after the limit asks before any work", async () => {
    await give("j4");
    const [first] = await runsOf("j4");
    await spend(first!.id, 130);
    const { jobs, cards } = counting();
    await expect(jobs.beforeCall(first!.id)).rejects.toThrow();
    await jobs.handedIn(org, "j4");
    expect(await row("j4")).toMatchObject({ state: "done" });
    expect(cards).toHaveLength(1);
    const before = (await runsOf("j4")).length;
    expect(await give("j4", { try: 2, task: "Make them shorter." })).toEqual({ status: "woken" });
    expect(await row("j4")).toMatchObject({ state: "limit" });
    expect(await runsOf("j4")).toHaveLength(before);
    await answer("j4", "Yes");
    expect((await runsOf("j4")).at(-1)!.prompt).toContain("Make them shorter.");
  }, 120_000);
});
