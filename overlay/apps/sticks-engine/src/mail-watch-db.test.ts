import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { routineWakeupJob } from "../../../packages/adapter-kit/src/background-jobs.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { openPulsarSession } from "./pulsar-session.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { stickUserName } from "./pulsar-signing.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// What "tell me when an email from X comes" does with the scheduling tool a Stick has always had, on made-up mail. The
// Stick makes a watch on gmail_search, and the engine's own schedule looks. All people and mail are made up.
const ORIGIN = "http://127.0.0.1:5173";
const ENGINE_SECRET = "engine-secret-for-tests-" + "mail-watch";
const AUTH_SECRET = "auth-secret-for-tests-" + "mail-watch-0000-0000";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

type Mail = { id: string; threadId: string; from: string; unread: boolean };

describe("a Stick's own watch on one sender's mail", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  let tenant: Tenant;
  let ann = "";
  let stick = "";
  let inbox: Mail[] = [];
  let looks = 0;
  const realFetch = globalThis.fetch;

  /** Gmail, as far as gmail_search needs it: from: and is:unread, newest first, no `messages` when nothing matches. */
  const gmail = (url: URL): Response => {
    looks++;
    const q = url.searchParams.get("q") ?? "";
    const from = /from:(\S+)/.exec(q)?.[1];
    const hits = inbox.filter((m) => (!from || m.from === from) && (!q.includes("is:unread") || m.unread));
    return Response.json(hits.length ? { messages: hits.map(({ id, threadId }) => ({ id, threadId })), resultSizeEstimate: hits.length } : { resultSizeEstimate: 0 });
  };

  const watch = async (name: string, tool: string, args: Record<string, unknown>, track: string[]) => {
    const id = randomUUID();
    const at = new Date();
    await handles.sql(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, watch, "nextRunAt", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, 'Tell Ann the mail came.', '{}', 'Africa/Johannesburg', true, true, $6::jsonb, $7, now(), now())`,
      [id, tenant.spaceId, stick, ann, name, JSON.stringify({ kind: "tool", tool, args, track, everyMinutes: 5, loud: false }), at],
    );
    await handles.jobs.enqueue(routineWakeupJob(id, at));
    return id;
  };
  const routine = (id: string) => prisma.routine.findUniqueOrThrow({ where: { id } });
  const runs = async (id: string) => prisma.run.findMany({ where: { routineId: id }, include: { task: true } });
  /** The next look, now instead of in five minutes. */
  const lookNow = async (id: string) => {
    const at = new Date();
    await handles.sql(`UPDATE routines SET "nextRunAt" = $2 WHERE id = $1`, [id, at]);
    await handles.jobs.enqueue(routineWakeupJob(id, at));
    await vi.waitFor(async () => expect((await routine(id)).nextRunAt?.getTime()).not.toBe(at.getTime()), { timeout: 30_000, interval: 100 });
  };
  const looked = (id: string) => vi.waitFor(async () => expect((await routine(id)).watchState).toBeTruthy(), { timeout: 30_000, interval: 100 });

  beforeAll(async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return url.hostname === "gmail.googleapis.com" ? gmail(url) : realFetch(input, init);
    });
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const { cmd = "" } = JSON.parse(raw || "{}") as { cmd?: string };
        res.setHeader("content-type", "application/json");
        if (req.url === "/sticks/directors") return res.end(JSON.stringify({ ok: true }));
        const asked = String(req.headers["x-requested-by"] ?? "").toLowerCase() === "ann@acme.co";
        if (cmd === "api.connectors.gmail.status") return res.end(JSON.stringify({ message: { connected: asked } }));
        if (cmd === "api.connectors.gmail.connection") return res.end(JSON.stringify({ message: asked ? { connection: { access_token: "made-up" } } : { status: "error", message: "nobody asked" } }));
        res.end(JSON.stringify({ message: {} }));
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-mail-watch-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-mail-watch-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    tenant = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, "acme", pulsarUrl);
    ann = engineUserId(tenant, "ann@acme.co");
    await openPulsarSession(handles.sql, { user: "ann@acme.co", role: "owner", tenant: "acme", guest: false }, AUTH_SECRET, new Date(), {
      orgId: tenant.orgId, spaceId: tenant.spaceId, userId: ann, userPrefix: tenant.userPrefix, platform: tenant.platform,
    });
    stick = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Lebo', 'Sales', '', '#A97EFE', now(), now())`,
      [stick, tenant.spaceId, ann],
    );
    await ensureStickSetup(handles.sql, { id: stick, spaceId: tenant.spaceId, userId: ann });
    await saveStickToken(handles.sql, stick, stickUserName(stick), `stk_${stick}`, ENGINE_SECRET);
  }, 600_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    askAnswerHooks.length = 0;
  });

  it("Gmail: starts the Stick when the sender writes, and costs no model turn before that", async () => {
    inbox = [];
    const id = await watch("Mail from Naledi", "gmail_search", { query: "from:naledi@supplier.co" }, ["id"]);
    await looked(id);
    const before = looks;
    inbox = [{ id: "m1", threadId: "t1", from: "someone@else.co", unread: true }];
    await lookNow(id);
    expect(looks).toBeGreaterThan(before);
    expect(await runs(id)).toHaveLength(0);
    inbox = [{ id: "m2", threadId: "t2", from: "naledi@supplier.co", unread: true }, ...inbox];
    await lookNow(id);
    await vi.waitFor(async () => expect(await runs(id)).toHaveLength(1), { timeout: 30_000, interval: 100 });
    // It is a run of its own: it knows the mail's id and nothing of the work the Stick waited in.
    const [run] = await runs(id);
    expect(run!.task.prompt).toContain("New: m2");
  });

  it("Gmail: a watch on unread mail also starts the Stick when the person has read it, for nothing", async () => {
    inbox = [{ id: "m3", threadId: "t3", from: "naledi@supplier.co", unread: true }];
    const id = await watch("Unread mail", "gmail_search", { query: "from:naledi@supplier.co is:unread" }, ["id"]);
    await looked(id);
    inbox = [{ ...inbox[0]!, unread: false }];
    await lookNow(id);
    await vi.waitFor(async () => expect(await runs(id)).toHaveLength(1), { timeout: 30_000, interval: 100 });
    expect((await runs(id))[0]!.task.prompt).toContain("Gone: m3");
  });

  it("the email plugin: such a watch can't look, and stops by itself", async () => {
    const id = await watch("Mail in another mailbox", "email_search", { query: "naledi@supplier.co" }, ["uid"]);
    await looked(id);
    for (let i = 0; i < 3 && (await routine(id)).active; i++) await lookNow(id);
    const r = await routine(id);
    expect(r.active).toBe(false);
    expect(JSON.stringify(r.watchState)).toMatch(/email_search|integration/);
    expect(await runs(id)).toHaveLength(0);
  });
});
