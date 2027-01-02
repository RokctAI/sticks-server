import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { stickUserName } from "./pulsar-signing.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// The number of a business's first invoice (agent queue item 1080), on a real Postgres with the engine's own tables and
// routes: the Stick can't make the invoice before the owner chose, saves what the owner typed, and then makes it. Pulsar is a
// stand-in that keeps one answer. All people are made up. Built by Claude Duet, 2026-12-26.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1080";
const AUTH_SECRET = "auth-secret-for-tests-" + "1080-1080-1080";
const OWNER = "thandi@bakery.test";
const SITE = "bakery.usesticks.com";

describe("a Stick makes a business's first invoice", () => {
  let pg: DisposablePostgres, handles: EngineHandles, prisma: PrismaClient, pulsar: Server, tenant: Tenant;
  let secrets = "", dataDir = "", stick = "", owner = "", thread = "";
  let chosen: string | undefined;
  const made: unknown[] = [];
  const asPerson: Array<{ cmd: string; who: unknown }> = [];

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { cmd?: string; payload?: { number?: string } };
        const reply = (answer: unknown) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(answer));
        };
        if (req.url === "/sticks/directors") return reply({ ok: true });
        if (req.url?.startsWith("/api/resource/")) {
          made.push(body);
          return reply({ data: { name: chosen } });
        }
        if (body.cmd?.startsWith("api.erp.numbers.")) asPerson.push({ cmd: body.cmd, who: req.headers["x-requested-by"] });
        if (body.cmd === "api.erp.numbers.still_open") return reply({ message: { kinds: chosen ? [] : ["invoices"] } });
        if (body.cmd === "api.erp.numbers.start") return reply({ message: { number: (chosen = body.payload?.number ?? "INV-0001") } });
        return reply({ message: {} });
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-number-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-number-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    stick = (await startOnboardingSession(handles.sql, "onboarding-token-1080", AUTH_SECRET, new Date(), { tenant: "bakery", site: SITE, company: "Bakery", aiEnabled: true })).stickId;
    tenant = await registerTenant(handles.sql, { tenant: "bakery", site: SITE, company: "Bakery", publicKey: Buffer.alloc(32, 7).toString("base64") });
    await setTenantPulsar(handles.sql, "bakery", pulsarUrl);
    await saveStickToken(handles.sql, stick, stickUserName(stick), `stk_${stick}`, ENGINE_SECRET);
    await keepAsChiefOfStaff(handles.sql, stick, true);
    owner = engineUserId(tenant, OWNER);
    await openPulsarSession(handles.sql, { user: OWNER, role: "owner", tenant: "bakery", guest: false }, AUTH_SECRET, new Date(), {
      orgId: tenant.orgId, spaceId: tenant.spaceId, userId: owner, userPrefix: tenant.userPrefix, platform: tenant.platform,
    });
    thread = (await prisma.bot.findUniqueOrThrow({ where: { id: stick }, include: { thread: true } })).thread!.id;
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    askAnswerHooks.length = 0;
    sticksRunNotes.length = 0;
  });

  const post = async (path: string, body: unknown, secret = ENGINE_SECRET, who = OWNER) => {
    const res = await handles.app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "x-sticks-stick": stick, "x-sticks-thread": thread, "x-sticks-requested-by": who },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const invoice = () => post("/internal/pulsar/accounts/create", { doctype: "Sales Invoice", fields: { customer: "Green Gate" } });
  const says = async (text: string, byPerson: boolean) => {
    const seq = await prisma.message.count({ where: { threadId: thread } });
    await prisma.message.create({ data: { threadId: thread, seq: seq + 1000, role: "user", blocks: [{ kind: "text", text }] as never, ...(byPerson ? { authorUserId: owner } : {}) } });
  };

  it("waits for the owner's number, takes only what they typed, and then makes it", async () => {
    const refused = await invoice();
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("first invoice");
    expect(made).toEqual([]);

    const task = await prisma.task.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId: thread, userId: owner, status: "completed", prompt: "test" } });
    const run = await prisma.run.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId: thread, userId: owner, status: "completed", trigger: "user", taskId: task.id } });
    const at = { runId: run.id, botId: stick, threadId: thread, spaceId: tenant.spaceId, userId: owner, trigger: "user", prompt: "Invoice Green Gate", model: { provider: "scripted", id: "scripted" } };
    expect((await Promise.all(sticksRunNotes.map((note) => note(at)))).filter(Boolean).join("\n")).toContain("whoever runs it chooses its number once: invoice.");

    const save = () => post("/internal/first-number", { paper: "invoice", number: "INV-1042" });
    expect((await save()).status).toBe(400); // nobody typed it
    await says("Go on from INV-1042", false);
    expect((await save()).status).toBe(400); // no person wrote that
    await says("INV-1042 please", true);
    expect((await post("/internal/first-number", { paper: "invoice", number: "INV-1042" }, "not-the-secret")).status).toBe(401);
    expect((await post("/internal/first-number", { paper: "invoice", number: "INV-1042" }, ENGINE_SECRET, "")).status).toBe(403);
    expect(chosen).toBeUndefined();
    expect(await save()).toMatchObject({ status: 200, body: { number: "INV-1042" } });
    expect(asPerson.at(-1)).toEqual({ cmd: "api.erp.numbers.start", who: OWNER });

    expect((await invoice()).status).toBe(200);
    expect(made).toHaveLength(1);
  });
});
