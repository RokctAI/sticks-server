import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// check_credits on a real Postgres with the engine's own tables and routes, as a Stick's run calls it (Ray 2026-12-24).
// Pulsar is a stand-in that knows two businesses by their address. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1224";
const AUTH_SECRET = "auth-secret-for-tests-" + "1224-1224-1224";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

describe("a Stick looks up its business's credits, on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  const tenants: Record<string, Tenant> = {};
  /** What Pulsar answers for each business's address. */
  const wallet: Record<string, Record<string, unknown>> = {};
  let paths: string[] = [];
  let ann = "";
  let sam = "";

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
    return id;
  };
  const makeRun = async (stick: string, userId: string, trigger = "user") => {
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: stick }, include: { thread: true } });
    const at = { spaceId: bot.spaceId, botId: stick, threadId: bot.thread!.id, userId, status: "completed" };
    const task = await prisma.task.create({ data: { ...at, prompt: "test" } });
    return (await prisma.run.create({ data: { ...at, taskId: task.id, trigger } })).id;
  };
  const check = async (stick: string, runId: string, args: Record<string, unknown> = {}, someoneElse = false) => {
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: stick } });
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ stick_id: stick, thread_id: thread.id, run_id: runId, someone_else: someoneElse, tool: "check_credits", args }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { result: Record<string, any> }).result;
  };
  const hidden = async (stick: string, runId: string, someoneElse: boolean) => {
    const q = new URLSearchParams({ stick, run: runId, someone_else: someoneElse ? "1" : "0" });
    const res = await handles.app.request(`/internal/stick-tools/hidden?${q}`, { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    return ((await res.json()) as { hidden: string[] }).hidden.includes("check_credits");
  };
  /** What the engine puts in front of the Stick when this run's turn starts. */
  const notes = async (stick: string, runId: string, prompt: string, trigger = "user") => {
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: stick } });
    const run = { runId, botId: stick, threadId: thread.id, spaceId: thread.spaceId, userId: thread.userId, trigger, prompt, model: { provider: "p", id: "m" } };
    return (await Promise.all(sticksRunNotes.map((n) => n(run).catch(() => undefined)))).filter(Boolean).join("\n");
  };

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        paths.push(`${req.headers["x-sticks-site"]} ${req.url}`);
        const answer = req.url === "/credits/balance" ? wallet[String(req.headers["x-sticks-site"])] : undefined;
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
    secrets = await mkdtemp(join(tmpdir(), "sticks-credits-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-credits-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_SHARED_ENGINE: "1" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    for (const tenant of ["hub", "acme", "globex"]) {
      const site = tenant === "hub" ? "platform.usesticks.com" : `${tenant}.usesticks.com`;
      tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY });
      await setTenantPulsar(handles.sql, tenant, pulsarUrl);
    }
    ann = await signIn("acme", "ann@acme.co");
    sam = await hire("acme", "Sam", ann);
  }, 600_000);

  beforeEach(() => {
    paths = [];
    wallet["acme.usesticks.com"] = { ok: true, balance_micros: 6_430_000, used_percent: 14, low: false, renews_at: "2027-01-08" };
    wallet["globex.usesticks.com"] = { ok: true, balance_micros: 990_000, used_percent: 85, low: true, renews_at: "2027-01-20" };
  });

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("gets the credits left, the renewal date and what it used of its own day", async () => {
    const { spaceId } = tenants.acme!;
    await prisma.usageRecord.create({ data: { spaceId, botId: sam, userId: ann, provider: "p", model: "m", costUsd: 1.2, createdAt: new Date() } });
    const a = await check(sam, await makeRun(sam, ann));
    expect(a).toMatchObject({ credits_left: 643, used_percent: 14, renews_on: "2027-01-08", your_day: { credits: 500, used: 120, left: 380 } });
    expect(a.facts).toContain("They renew on 8 January 2027");
  });

  it("with few and with none left it says that big work may not fit", async () => {
    wallet["acme.usesticks.com"] = { ok: true, balance_micros: 1_200_000, used_percent: 84, low: true, renews_at: "2027-01-08" };
    const few = await check(sam, await makeRun(sam, ann), { steps: 300 });
    expect(few).toMatchObject({ credits_left: 120, work: { steps: 300, fits: "no" } });
    expect(few.do).toContain("tell the person in one plain sentence");
    wallet["acme.usesticks.com"] = { ok: true, balance_micros: 0, used_percent: 100, low: true, renews_at: "2027-01-08" };
    expect(await check(sam, await makeRun(sam, ann), { steps: 5 })).toMatchObject({ credits_left: 0, work: { fits: "no" } });
  });

  it("reads its own business's credits only, whatever it sends along", async () => {
    const gus = await signIn("globex", "gus@globex.co");
    const thabo = await hire("globex", "Thabo", gus);
    expect((await check(thabo, await makeRun(thabo, gus), { stick: sam, stick_id: sam, org: tenants.acme!.orgId })).credits_left).toBe(99);
    expect((await check(sam, await makeRun(sam, ann))).credits_left).toBe(643);
    expect(paths.filter((p) => p.endsWith("/credits/balance")).sort()).toEqual(["acme.usesticks.com /credits/balance", "globex.usesticks.com /credits/balance"]);
  });

  it("the hub has no limit, so Pulsar isn't asked", async () => {
    const owner = await signIn("hub", "Administrator");
    const mandy = await hire("hub", "Mandy", owner);
    expect((await check(mandy, await makeRun(mandy, owner))).credit_limit).toBe("none");
    expect(paths.filter((p) => p.includes(" /credits/"))).toEqual([]);
  });

  it("an outsider in a chat app gets no figure and no tool; a person of the business has it", async () => {
    const run = await makeRun(sam, ann);
    expect(await hidden(sam, run, false)).toBe(false);
    expect(await hidden(sam, run, true)).toBe(true);
    const a = await check(sam, run, {}, true);
    expect(Object.keys(a).sort()).toEqual(["do", "start_big_work"]);
    // A run of a person who left the business is nobody's.
    const cy = await signIn("acme", "cy@acme.co");
    const his = await makeRun(sam, cy);
    expect((await check(sam, his)).credits_left).toBe(643);
    await handles.sql(`DELETE FROM member WHERE "userId" = $1`, [cy]);
    expect((await check(sam, his)).credits_left).toBeUndefined();
  });

  it("a person who asks has the answer in front of the Stick when its turn starts", async () => {
    expect(await notes(sam, await makeRun(sam, ann), "How many credits do we have left?")).toContain("643 credits left (14% used). They renew on 8 January 2027");
    expect(await notes(sam, await makeRun(sam, ann), "Morning Sam")).not.toContain("credits");
    expect(await notes(sam, await makeRun(sam, ann, "messaging"), "How many credits do we have left?", "messaging")).not.toContain("643");
  });

  it("only the engine's own runs may call it, and it leaves nothing behind", async () => {
    expect((await handles.app.request("/internal/credits/look")).status).toBe(401);
    expect((await handles.app.request("/internal/credits/look", { headers: { authorization: `Bearer ${"x".repeat(20)}`, "x-sticks-stick": sam } })).status).toBe(401);
    await check(sam, await makeRun(sam, ann), { steps: 900 });
    // Reserve, extend, settle and charge were never asked for, and no card, pause or push was written.
    expect(paths.filter((p) => p.includes(" /credits/") && !p.endsWith("/credits/balance"))).toEqual([]);
    expect(await handles.sql(`SELECT 1 FROM sticks_day_stops WHERE bot_id = $1`, [sam])).toEqual([]);
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: sam } });
    expect(await prisma.message.count({ where: { threadId: thread.id } })).toBe(0);
  });
});
