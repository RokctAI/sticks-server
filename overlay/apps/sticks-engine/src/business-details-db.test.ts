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

// The business's own website (agent queue item 1343), on a real Postgres with the engine's own tables and routes: a Stick is told what
// Pulsar holds, saves what the owner typed, and hears the website chat's site only when it answers there. Pulsar is a stand-in
// that keeps one business. All people are made up. Built by Claude Duet, 2027-01-02.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1343";
const AUTH_SECRET = "auth-secret-for-tests-" + "1343-1343-1343";
const OWNER = "thandi@bakery.test";
const SITE = "bakery.usesticks.com";

describe("a Stick knows its business's website", () => {
  let pg: DisposablePostgres, handles: EngineHandles, prisma: PrismaClient, pulsar: Server, tenant: Tenant;
  let secrets = "", dataDir = "", stick = "", owner = "", thread = "";
  const held = { business: "Bakery", website: "", no_website: false, app: "", no_app: false, phone: "", address: "", chat: { site: "", stick: "" } };
  const asPerson: Array<{ cmd: string; who: unknown }> = [];

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { cmd?: string; payload?: { website?: string } };
        const reply = (answer: unknown) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(answer));
        };
        if (req.url === "/sticks/directors") return reply({ ok: true });
        if (body.cmd?.startsWith("api.erp.own_contact.")) asPerson.push({ cmd: body.cmd, who: req.headers["x-requested-by"] });
        if (body.cmd === "api.erp.own_contact.told") return reply({ message: { ...held, may_save: req.headers["x-requested-by"] === OWNER } });
        if (body.cmd === "api.erp.own_contact.save_for") {
          Object.assign(held, body.payload?.website === "none" ? { no_website: true } : { website: body.payload?.website, no_website: false });
          return reply({ message: held });
        }
        return reply({ message: {} });
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-details-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-details-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    stick = (await startOnboardingSession(handles.sql, "onboarding-token-1343", AUTH_SECRET, new Date(), { tenant: "bakery", site: SITE, company: "Bakery", aiEnabled: true })).stickId;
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
  const says = async (text: string, byPerson: boolean) => {
    const seq = await prisma.message.count({ where: { threadId: thread } });
    await prisma.message.create({ data: { threadId: thread, seq: seq + 1000, role: "user", blocks: [{ kind: "text", text }] as never, ...(byPerson ? { authorUserId: owner } : {}) } });
  };

  const notes = async () => {
    const task = await prisma.task.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId: thread, userId: owner, status: "completed", prompt: "test" } });
    const run = await prisma.run.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId: thread, userId: owner, status: "completed", trigger: "user", taskId: task.id } });
    const at = { runId: run.id, botId: stick, threadId: thread, spaceId: tenant.spaceId, userId: owner, trigger: "user", prompt: "Look at my website", model: { provider: "scripted", id: "scripted" } };
    return (await Promise.all(sticksRunNotes.map((note) => note(at)))).filter(Boolean).join("\n");
  };

  it("asks for the website once, saves what the owner typed, and knows it from the next turn on", async () => {
    const before = await notes();
    expect(before).toContain("The business you work in: Bakery.");
    expect(before).toContain("save_business_details");

    const save = (who = OWNER, secret = ENGINE_SECRET) => post("/internal/business-details", { website: "sunnybakery.test" }, secret, who);
    expect((await save()).status).toBe(400); // nobody typed it
    await says("it is sunnybakery.test", false);
    expect((await save()).status).toBe(400); // no person wrote that
    await says("It's https://sunnybakery.test/", true);
    expect((await save(OWNER, "not-the-secret")).status).toBe(401);
    expect((await save("")).status).toBe(403);
    expect(held.website).toBe("");
    expect(await save()).toMatchObject({ status: 200, body: { website: "sunnybakery.test" } });
    expect(asPerson.at(-1)).toEqual({ cmd: "api.erp.own_contact.save_for", who: OWNER });

    const after = await notes();
    expect(after).toContain("https://sunnybakery.test");
    expect(after).not.toMatch(/Not known yet: its website/);
    expect(after).not.toContain("You answer the visitors");
  });

  it("knows which site it answers on when the website chat is its work", async () => {
    await post("/internal/business-details", { website: "sunnybakery.test" }); // the next turn asks Pulsar again
    held.chat = { site: "cakes.test", stick };
    expect(await notes()).toContain("You answer the visitors of cakes.test");
    expect(held.website).toBe("sunnybakery.test");
  });
});
