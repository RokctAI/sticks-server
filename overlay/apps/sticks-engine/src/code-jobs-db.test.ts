import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sticksTurnSteer } from "../../../packages/adapters/src/runtime/pi/tools/turn-budget.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { runFinishedHooks } from "../../../packages/db/src/threads/events.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { CodeJobs } from "./code-jobs.js";
import { spentSince } from "./day-limit.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { startOnboardingSession } from "./onboarding-sessions.js";
import { openPulsarSession } from "./pulsar-session.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// A Stick asks before it works on a business's code (Ray 2026-12-26), on a real Postgres with the engine's own tables,
// routes and answer path. GitHub is a stand-in that keeps what was written. All people and businesses are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0126";
const AUTH_SECRET = "auth-secret-for-tests-" + "0126-0126-0126";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const JOB = { owner: "acme", repo: "website", title: "Fix the total on your quotes.", question: "Should I fix the total on your quotes?", job: "The total leaves out VAT. I'll correct it.", change: "draft" };
const SHA = "a".repeat(40);

describe("a Stick asks before it works on code", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  const tenants: Record<string, Tenant> = {};
  const sticks: Record<string, string> = {};
  const people: Record<string, { id: string; bearer: string }> = {};
  /** What GitHub was asked to change: "METHOD path" and the body. */
  let written: Array<{ call: string; body: Record<string, unknown> }> = [];

  const signUp = async (tenant: string, users: Record<string, string>) => {
    const site = `${tenant}.usesticks.com`;
    const { stickId } = await startOnboardingSession(handles.sql, `onboarding-token-0126-${tenant}`, AUTH_SECRET, new Date(), { tenant, site, company: tenant, aiEnabled: true });
    const t = (tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY }));
    sticks[tenant] = stickId;
    for (const [user, role] of Object.entries(users)) {
      const s = await openPulsarSession(handles.sql, { user, role, tenant, guest: false } as never, AUTH_SECRET, new Date(), { orgId: t.orgId, spaceId: t.spaceId, userId: engineUserId(t, user), userPrefix: t.userPrefix, platform: t.platform });
      people[user] = { id: engineUserId(t, user), bearer: s.bearer };
    }
  };
  const makeRun = async (who: string, tenant = "acme", status = "running") => {
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: sticks[tenant]! }, include: { thread: true } });
    const at = { spaceId: bot.spaceId, botId: bot.id, threadId: bot.thread!.id, userId: people[who]!.id, status };
    const task = await prisma.task.create({ data: { ...at, prompt: "Our quotes add up wrong" } as never });
    return prisma.run.create({ data: { ...at, trigger: "user", taskId: task.id } as never });
  };
  const request = async (method: string, path: string, authorization?: string, body?: unknown) => {
    const res = await handles.app.request(path, { method, headers: { "content-type": "application/json", origin: ORIGIN, ...(authorization ? { authorization } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  type RunRow = Awaited<ReturnType<typeof makeRun>>;
  /** A tool as the Stick's run calls it. */
  const tool = async (run: RunRow, name: string, args: Record<string, unknown>, someone_else = false) => {
    const r = await request("POST", "/internal/stick-tools/call", `Bearer ${ENGINE_SECRET}`, { stick_id: run.botId, thread_id: run.threadId, run_id: run.id, someone_else, tool: name, args });
    return { status: r.status, result: r.body.result as Record<string, unknown> | undefined, error: String(r.body.error ?? "") };
  };
  const as = (who: string) => `Bearer ${people[who]!.bearer}`;
  const newest = async () => ((await handles.sql(`SELECT * FROM sticks_code_jobs WHERE bot_id = $1 ORDER BY created_at DESC LIMIT 1`, [sticks.acme!])) as Array<Record<string, unknown>>)[0]!;
  const answer = async (by: string, runId: unknown, messageId: unknown, words: string) => {
    const input = { spaceId: tenants.acme!.spaceId, runId, messageId, answeredByUserId: people[by]!.id, answer: words };
    for (const hook of askAnswerHooks) if (await hook(input as never)) return true;
    return false;
  };
  const startedAgain = async () => (await prisma.run.findMany({ where: { botId: sticks.acme!, trigger: "follow_up" }, include: { task: true }, orderBy: { createdAt: "asc" } })).map((r) => ({ prompt: r.task.prompt, userId: r.userId }));
  const chat = async () => (await prisma.message.findMany({ where: { thread: { botId: sticks.acme! } }, orderBy: { seq: "asc" } })).map((m) => JSON.stringify(m.blocks)).join("\n");
  const spend = async (run: RunRow, credits: number) => {
    await prisma.usageRecord.create({ data: { spaceId: run.spaceId, botId: run.botId, userId: run.userId, runId: run.id, provider: "p", model: "m", inputTokens: 1, outputTokens: 1, costUsd: credits / 100 } as never });
  };
  /** The card, and a run of the job after Lebo pressed Start. */
  const started = async (more: Record<string, unknown> = {}) => {
    const run = await makeRun("lebo");
    expect((await tool(run, "github_start_code_job", { ...JOB, ...more })).result).toMatchObject({ card_shown: true });
    const job = await newest();
    expect((await request("POST", `/internal/code-jobs/${job.id}/start`, as("lebo"), {})).status).toBe(200);
    // The app reads how the card ended from the answer it was closed with.
    expect(await chat()).toContain('"answer":"start"');
    return { id: String(job.id), run };
  };
  const draft = async (run: RunRow) => {
    await tool(run, "github_create_branch", { ...JOB, branch: "quotes", sha: SHA });
    await tool(run, "github_write_file", { ...JOB, path: "quote.ts", content: "x", message: "Correct the sum on the quote page", branch: "main" });
    await tool(run, "github_create_pull_request", { ...JOB, title: "Fix the total", base: "main" });
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-code-secrets-"));
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const files = { db_password: password, content_key: randomBytes(32).toString("base64"), engine_secret: ENGINE_SECRET, github_app_id: "1", github_app_private_key: key, github_app_slug: "sticks", github_app_client_id: "Iv1", github_app_client_secret: "made-up" };
    for (const [name, value] of Object.entries(files)) await writeFile(join(secrets, name), value);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-code-data-"));
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).startsWith("https://api.github.com")) return real(url as string, init);
      const path = String(url).slice("https://api.github.com".length);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const say = (answer: unknown, status = 200) => new Response(JSON.stringify(answer), { status });
      if (path.endsWith("/access_tokens")) return say({ token: "ghs_1", expires_at: "2099-01-01T00:00:00Z" });
      if (path.startsWith("/installation/repositories")) return say({ repositories: ["Acme/website", "Acme/orders"].map((full_name) => ({ full_name, private: true, description: "About it" })) });
      if (method !== "GET") written.push({ call: `${method} ${path}`, body });
      if (path.endsWith("/git/refs")) return say({ ref: body.ref });
      if (path.endsWith("/git/ref/heads/stick/site")) return say({ object: { sha: SHA } });
      if (path.includes("/git/trees/")) return say({ sha: "t0", tree: [{ path: "README.md", type: "blob" }] });
      if (path.endsWith("/git/trees") || path.endsWith("/git/commits")) return say({ sha: "b".repeat(40) });
      if (path.endsWith("/pulls")) return say({ number: 7, html_url: "https://github.com/Acme/website/pull/7" });
      if (path.endsWith("/pulls/7")) return say({ node_id: "PR", draft: true, head: { sha: SHA, ref: "stick/quotes" } });
      if (path.endsWith("/merge")) return say({ merged: true });
      return say({});
    });
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    // The Stick's own runs are not played here: each test does what a run would.
    vi.spyOn(handles.jobs, "enqueue").mockResolvedValue(undefined as never);
    await signUp("acme", { lebo: "owner", sam: "member" });
    await signUp("juvo", { ann: "owner" });
    await handles.sql(`CREATE TABLE IF NOT EXISTS sticks_github_installs (org_id text, installation_id bigint, account text, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, installation_id))`);
    await handles.sql(`INSERT INTO sticks_github_installs (org_id, installation_id, account) VALUES ($1, 5, 'Acme')`, [tenants.acme!.orgId]);
  }, 240_000);
  beforeEach(async () => {
    written = [];
    await handles.sql(`DELETE FROM sticks_code_jobs`).catch(() => undefined);
    await prisma.usageRecord.deleteMany({});
    await prisma.run.updateMany({ where: {}, data: { status: "completed" } });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await handles?.stop();
    await pg?.stop();
    for (const d of [secrets, dataDir]) if (d) await rm(d, { recursive: true, force: true });
  });

  it("shows one card and touches nothing before the Start", async () => {
    const run = await makeRun("lebo");
    expect((await tool(run, "github_read_file", { ...JOB, path: "a" })).error).toMatch(/github_start_code_job/);
    expect((await tool(run, "github_start_code_job", { ...JOB, repo: "secret" })).result?.error).toMatch(/Acme\/website, Acme\/orders/);
    expect((await tool(run, "github_start_code_job", JOB)).result).toMatchObject({ card_shown: true });
    const job = await newest();
    expect(job).toMatchObject({ state: "asked", repo: "Acme/website", credits: 200, title: "Fix the total on your quotes" });
    expect(await chat()).toContain("Should I fix the total on your quotes?");
    expect((await tool(run, "github_read_file", { ...JOB, path: "a" })).error).toMatch(/github_start_code_job/);
    // A newer one takes its place, so there is one card to answer.
    await tool(run, "github_start_code_job", { ...JOB, change: "look" });
    expect(await handles.sql(`SELECT 1 FROM sticks_code_jobs WHERE state = 'asked'`)).toHaveLength(1);
    expect((await request("POST", `/internal/code-jobs/${job.id}/start`, as("lebo"), {})).status).toBe(409);
    expect(written).toEqual([]);
  });

  it("a run is offered GitHub's tools only once somebody pressed Start, and then all it may use", async () => {
    const offered = async (run: RunRow) => {
      const { body } = await request("GET", `/internal/stick-tools/hidden?${new URLSearchParams({ stick: run.botId, run: run.id, someone_else: "0" })}`, `Bearer ${ENGINE_SECRET}`);
      // The App's plugin waits as a draft on a fresh engine; what is looked at here is only what the job closes.
      return ["github_get_repo", "github_list_files", "github_write_file", "github_merge_pull_request"].filter((name) => !(body.hidden as string[]).includes(name));
    };
    expect(await offered(await makeRun("lebo"))).toEqual([]);
    const { run } = await started({ change: "look" });
    expect(await offered(run)).toEqual(["github_get_repo", "github_list_files"]);
    // What it lists is really there for it.
    expect((await tool(run, "github_get_repo", JOB)).status).toBe(200);
    await tool(run, "github_finish_code_job", { summary: "It adds up." });
    expect(await offered(run)).toEqual([]);
    const second = await started();
    expect(await offered(second.run)).toHaveLength(4);
    await draft(second.run);
    await tool(second.run, "github_finish_code_job", { summary: "The draft is ready." });
    expect(await offered(second.run)).toEqual(["github_merge_pull_request"]);
    // Another business's Stick gets nothing of it.
    expect(await offered(await makeRun("ann", "juvo"))).toEqual([]);
  });

  it("shows no card for somebody outside the business, or where GitHub isn't connected", async () => {
    expect((await tool(await makeRun("lebo"), "github_start_code_job", JOB, true)).status).toBe(403);
    expect((await tool(await makeRun("ann", "juvo"), "github_start_code_job", JOB)).result?.error).toMatch(/connect_app/);
    expect(await handles.sql(`SELECT 1 FROM sticks_code_jobs`)).toHaveLength(0);
  });

  it("only the business's own owner or admin starts it; others see the card or nothing", async () => {
    await tool(await makeRun("sam"), "github_start_code_job", JOB);
    const job = await newest();
    const at = `/internal/code-jobs/${job.id}`;
    for (const who of [undefined, "ann"] as const) {
      const auth = who && as(who);
      for (const [method, path] of [["GET", at], ["GET", `${at}/repos`], ["POST", `${at}/start`], ["POST", `${at}/stop`]] as const) expect((await request(method, path, auth, method === "POST" ? {} : undefined)).status, `${who} ${path}`).toBe(404);
    }
    expect((await request("POST", `${at}/start`, as("sam"), {})).status).not.toBe(200);
    await answer("sam", job.run_id, job.message_id, "start");
    expect(await newest()).toMatchObject({ state: "asked" });
    expect((await request("GET", at, as("lebo"))).body).toMatchObject({ can_start: true, state: "asked", used: 0 });
    expect((await request("GET", `${at}/repos`, as("lebo"))).body.repos).toEqual([{ name: "Acme/website", about: "About it" }, { name: "Acme/orders", about: "About it" }]);
  });

  it("starts with what the person changed on the card, and only once", async () => {
    await tool(await makeRun("lebo"), "github_start_code_job", JOB);
    const at = `/internal/code-jobs/${(await newest()).id}/start`;
    expect((await request("POST", at, as("lebo"), { repo: "Other/thing" })).status).toBe(409);
    expect((await request("POST", at, as("lebo"), { credits: 9000 })).status).toBe(400);
    const both = await Promise.all([1, 2].map(() => request("POST", at, as("lebo"), { job: "Only the PDF.", repo: "acme/orders", change: "look", credits: 100 })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await newest()).toMatchObject({ state: "working", repo: "Acme/orders", change: "look", credits: 100, job: "Only the PDF." });
    const last = (await startedAgain()).at(-1)!;
    expect(last.userId).toBe(people.lebo!.id);
    expect(last.prompt).toMatch(/Only the PDF\..*may only look/);
    const run = await makeRun("lebo");
    expect((await tool(run, "github_create_branch", { owner: "acme", repo: "orders", branch: "x", sha: SHA })).error).toMatch(/Only look/);
    expect((await tool(run, "github_read_file", { ...JOB, path: "a" })).error).toMatch(/Acme\/orders only/);
    expect(written).toEqual([]);
  });

  it("works on its own branch, hands in a draft, and merges only that one later", async () => {
    const { id, run } = await started();
    expect((await tool(run, "github_write_file", { ...JOB, path: "quote.ts", content: "x", message: "m", branch: "main" })).error).toMatch(/branch first/);
    await draft(run);
    expect(written.map((w) => w.call)).toEqual(["POST /repos/acme/website/git/refs", "PUT /repos/acme/website/contents/quote.ts", "POST /repos/acme/website/pulls"]);
    expect(written.map((w) => w.body)).toEqual([expect.objectContaining({ ref: "refs/heads/stick/quotes" }), expect.objectContaining({ branch: "stick/quotes" }), expect.objectContaining({ head: "stick/quotes", draft: true })]);
    await tool(run, "github_write_file", { ...JOB, path: "quote.ts", content: "y", message: "Add a test" });
    await spend(run, 64);
    expect((await request("GET", `/internal/code-jobs/${id}`, as("lebo"))).body).toMatchObject({ state: "working", files: 1, used: 64, step: { kind: "write", text: "Add a test" } });
    expect((await tool(run, "github_finish_code_job", { summary: "VAT is in the total now." })).result).toMatchObject({ handed_in: true });
    await spend(run, 50);
    expect((await request("GET", `/internal/code-jobs/${id}`, as("lebo"))).body).toMatchObject({ state: "done", used: 64, result: "VAT is in the total now.", draft_url: "https://github.com/Acme/website/pull/7", merged: false });
    // Handed in: no more writing, and no other pull request.
    expect((await tool(run, "github_write_file", { ...JOB, path: "b", content: "x", message: "m" })).error).toMatch(/finished/);
    expect((await tool(run, "github_merge_pull_request", { ...JOB, pull_number: "8" })).error).toMatch(/own code job/);
    written = [];
    expect((await tool(run, "github_merge_pull_request", { ...JOB, pull_number: "7" })).result).toMatchObject({ merged: true });
    expect(written.map((w) => w.call)).toEqual(["POST /graphql", "PUT /repos/acme/website/pulls/7/merge"]);
    expect((await request("GET", `/internal/code-jobs/${id}`, as("lebo"))).body).toMatchObject({ merged: true });
  });

  it("puts a whole new website on the job's own branch, and the card counts its files", async () => {
    const { id, run } = await started();
    const site = { ...JOB, name: "Borehole Weekly", tagline: "Water for people with their own borehole", branch: "main" };
    expect((await tool(run, "github_add_starter_site", site)).error).toMatch(/branch first/);
    await tool(run, "github_create_branch", { ...JOB, branch: "site", sha: SHA });
    const { result } = await tool(run, "github_add_starter_site", site);
    expect(result).toMatchObject({ written: true });
    expect(written.map((w) => w.call)).toEqual(["POST /repos/acme/website/git/refs", "POST /repos/acme/website/git/trees", "POST /repos/acme/website/git/commits", "PATCH /repos/acme/website/git/refs/heads/stick/site"]);
    expect((await request("GET", `/internal/code-jobs/${id}`, as("lebo"))).body).toMatchObject({ state: "working", files: (result!.files as string[]).length, step: { kind: "write", text: "Borehole Weekly" } });
  });

  it("closes its tools at the credits it was given, asks, and goes on only with a yes", async () => {
    const { run } = await started({ credits: 100 });
    await draft(run);
    await spend(run, 120);
    const read = await tool(run, "github_get_checks", { ...JOB, ref: "stick/quotes" });
    expect(read.error).toMatch(/used the credits/);
    const job = await newest();
    expect(job).toMatchObject({ state: "limit" });
    expect(await chat()).toContain("I've used 120 credits on this code job. Should I go on?");
    expect(sticksTurnSteer(run.id)).toMatch(/A card asks them/);
    await answer("sam", job.limit_run_id, job.limit_message_id, "go_on");
    expect(await newest()).toMatchObject({ state: "limit" });
    await answer("lebo", job.limit_run_id, job.limit_message_id, "go_on");
    expect(await newest()).toMatchObject({ state: "working", credits: 220 });
    expect((await startedAgain()).at(-1)!.prompt).toMatch(/about 100 credits more/);
  });

  it("with no limit it is never closed or asked about, and only the person can pick that", async () => {
    await tool(await makeRun("lebo"), "github_start_code_job", { ...JOB, credits: 0 });
    const at = `/internal/code-jobs/${(await newest()).id}`;
    expect(await newest()).toMatchObject({ credits: 200 });
    expect((await request("GET", at, as("lebo"))).body.choices).toEqual([100, 200, 500, 0]);
    for (const credits of [null, "", false]) expect((await request("POST", `${at}/start`, as("lebo"), { credits })).status).toBe(400);
    expect((await request("POST", `${at}/start`, as("lebo"), { credits: 0 })).status).toBe(200);
    expect((await startedAgain()).at(-1)!.prompt).toMatch(/no limit on credits/);
    const run = await makeRun("lebo");
    await draft(run);
    await spend(run, 9000);
    expect((await tool(run, "github_get_checks", { ...JOB, ref: "stick/quotes" })).error).toBeFalsy();
    expect(sticksTurnSteer(run.id)).toBeFalsy();
    expect((await request("GET", at, as("lebo"))).body).toMatchObject({ state: "working", credits: 0, used: 9000 });
    expect((await newest()).limit_message_id).toBeNull();
    expect((await request("POST", `${at}/stop`, as("lebo"), {})).status).toBe(200);
  });

  it("a run that reads no more GitHub gets a few calls after the limit to say so, then ends", async () => {
    const { run } = await started({ credits: 100 });
    const cards: string[] = [];
    const jobs = new CodeJobs({
      query: handles.sql, spent: (stick: string, since: Date) => spentSince(handles.sql, stick, since),
      postAsk: async (_stick: unknown, text: string) => (cards.push(text), { runId: "r", messageId: "m" }),
    } as unknown as ConstructorParameters<typeof CodeJobs>[0]);
    // A run that never touched the job is never held up, whatever the job spent.
    await jobs.beforeCall("other");
    await jobs.pass(run.botId, "read_file", JOB, run.id);
    await spend(run, 85);
    await jobs.beforeCall(run.id);
    expect(jobs.steer({ runId: run.id })).toMatch(/nearly used/);
    expect(jobs.steer({ runId: run.id })).toBeUndefined();
    await spend(run, 20);
    for (let i = 0; i < 3; i++) await jobs.beforeCall(run.id);
    expect(jobs.steer({ runId: run.id })).toMatch(/has used the credits/);
    await expect(jobs.beforeCall(run.id)).rejects.toMatchObject({ sticksTerminal: true });
    expect(cards).toEqual(["I've used 105 credits on this code job. Should I go on?"]);
  });

  it("stops when the person says so, and what is on the branch stays", async () => {
    const { id, run } = await started();
    await draft(run);
    expect((await request("POST", `/internal/code-jobs/${id}/stop`, as("lebo"), {})).body).toMatchObject({ state: "stopped" });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("cancelled");
    expect((await tool(run, "github_write_file", { ...JOB, path: "b", content: "x", message: "m" })).error).toMatch(/github_start_code_job/);
    expect((await request("POST", `/internal/code-jobs/${id}/stop`, as("lebo"), {})).status).toBe(409);
  });

  it("is pushed on once when a run ends without handing it in, and then says it stopped", async () => {
    const { run } = await started();
    await prisma.run.updateMany({ where: { botId: sticks.acme! }, data: { status: "completed" } });
    const end = async (r: RunRow) => {
      await prisma.run.updateMany({ where: { botId: sticks.acme! }, data: { status: "completed" } });
      for (const hook of runFinishedHooks) await Promise.resolve(hook({ runId: r.id, outcome: "completed", spaceId: r.spaceId, threadId: r.threadId, botId: r.botId } as never)).catch(() => undefined);
    };
    await end(run);
    expect(await newest()).toMatchObject({ state: "working", nudged: true });
    expect((await startedAgain()).at(-1)!.prompt).toMatch(/isn't handed in yet/);
    await end(await makeRun("lebo"));
    expect(await newest()).toMatchObject({ state: "stopped" });
  });

  it("Not now ends the card, and nothing starts", async () => {
    await tool(await makeRun("lebo"), "github_start_code_job", JOB);
    const before = (await startedAgain()).length;
    const job = await newest();
    await answer("lebo", job.run_id, job.message_id, "not_now");
    expect(await newest()).toMatchObject({ state: "declined" });
    expect(await startedAgain()).toHaveLength(before);
  });
});
