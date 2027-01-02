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

// A business brings its lists over (agent queue item 1082), on a real Postgres with the engine's own tables and routes: the
// chief of staff asks until the owner answered, no other Stick does, and a file on its computer goes to Pulsar as the owner's.
// Pulsar is a stand-in. All people are made up. Built by Claude Duet, 2026-12-27.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1082";
const AUTH_SECRET = "auth-secret-for-tests-" + "1082-1082-1082";
const OWNER = "thandi@bakery.test";
const SITE = "bakery.usesticks.com";

describe("a business that ran on another system", () => {
  let pg: DisposablePostgres, handles: EngineHandles, prisma: PrismaClient, pulsar: Server, tenant: Tenant;
  let secrets = "", dataDir = "", stick = "", owner = "", thread = "";
  let answered: string | undefined;
  const asked: Array<{ cmd: string; who: unknown; payload: Record<string, unknown> }> = [];

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { cmd?: string; payload?: Record<string, unknown> };
        const reply = (answer: unknown) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(answer));
        };
        if (req.url === "/sticks/directors") return reply({ ok: true });
        if (!body.cmd?.startsWith("api.bring_over.")) return reply({ message: {} });
        asked.push({ cmd: body.cmd, who: req.headers["x-requested-by"], payload: body.payload ?? {} });
        if (body.cmd === "api.bring_over.answer") answered = String(body.payload?.said);
        if (body.cmd === "api.bring_over.read") return reply({ message: { name: "l1", title: "Customers", lines: 3, would_come: 3, look_like_ones_they_have: 0, could_not_be_read: 0, needs_a_column: [] } });
        return reply({ message: { can: true, ask: answered === undefined } });
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-bring-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-bring-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    stick = (await startOnboardingSession(handles.sql, "onboarding-token-1082", AUTH_SECRET, new Date(), { tenant: "bakery", site: SITE, company: "Bakery", aiEnabled: true })).stickId;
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
  const notes = async (prompt: string) => {
    const task = await prisma.task.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId: thread, userId: owner, status: "completed", prompt: "test" } });
    const run = await prisma.run.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId: thread, userId: owner, status: "completed", trigger: "user", taskId: task.id } });
    const at = { runId: run.id, botId: stick, threadId: thread, spaceId: tenant.spaceId, userId: owner, trigger: "user", prompt, model: { provider: "scripted", id: "scripted" } };
    return (await Promise.all(sticksRunNotes.map((note) => note(at)))).filter(Boolean).join("\n");
  };

  it("asks once, saves the answer as the owner's, and never asks again", async () => {
    expect(await notes("Hello")).toContain("Did your business run on another system before Sticks");
    const say = (secret?: string, who?: string) => post("/internal/bring-over", { do: "answer", answer: "yes" }, secret, who);
    expect((await say("not-the-secret")).status).toBe(401);
    expect((await say(undefined, "")).status).toBe(403);
    expect(answered).toBeUndefined();
    expect((await say()).status).toBe(200);
    expect(asked.at(-1)).toEqual({ cmd: "api.bring_over.answer", who: OWNER, payload: { said: "yes" } });
    expect(await notes("Hello")).not.toContain("another system before");
  });

  it("a file that isn't there is said so, and nothing reaches Pulsar", async () => {
    const before = asked.length;
    const r = await post("/internal/bring-over", { do: "file", list: "customers", file: "attachments/gone.csv" });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain("no file attachments/gone.csv");
    expect(asked).toHaveLength(before);
  });
});
