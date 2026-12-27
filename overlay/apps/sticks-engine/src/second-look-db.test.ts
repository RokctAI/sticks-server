import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sticksStepLooks } from "../../../packages/adapters/src/runs/tools/run-tools.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { createThreadMessageInTransaction } from "../../../packages/db/src/threads/messages.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { stickUserName } from "./pulsar-signing.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// The second look before a step leaves the business (second-look.ts, agent queue item 1155), on the real engine and a real
// database, by the route a Stick's own tools use. The check model, Pulsar, Gmail, Outlook, Google Calendar, Slack, WhatsApp
// and QuickBooks are stand-ins: nothing in here can reach the internet. Made-up people and mail.
const ORIGIN = "http://127.0.0.1:5173";
const ENGINE_SECRET = "engine-secret-for-tests-" + "1155";
const AUTH_SECRET = "auth-secret-for-tests-" + "1155-1155-1155";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const AT = { start: "2026-12-29T10:00:00+02:00", end: "2026-12-29T11:00:00+02:00" };

/** Every way out through an app somebody connected, and who it would reach. */
const WAYS: Array<[tool: string, args: Record<string, unknown>, reaches: string]> = [
  ["gmail_send", { to: "sipho@example.com", subject: "Invoice", body: "Please pay." }, "sipho@example.com"],
  ["m365_send_mail", { to: "sipho@example.com", subject: "Invoice", body: "Please pay." }, "sipho@example.com"],
  ["calendar_create_event", { summary: "Site visit", ...AT, attendees: ["sipho@example.com"] }, "sipho@example.com"],
  ["m365_create_event", { subject: "Site visit", ...AT, attendees: ["sipho@example.com"] }, "sipho@example.com"],
  ["slack_post_message", { channel_id: "C1", text: "The price list" }, "C1"],
  ["slack_reply_thread", { channel_id: "C1", thread_ts: "1.2", text: "The price list" }, "C1"],
  ["whatsapp_send_text", { to: "27820000000", text: "Please pay." }, "27820000000"],
  ["whatsapp_send_file", { to: "27820000000", link: "https://files.example.com/a.pdf" }, "27820000000"],
  ["qbo_create_invoice", { customer_id: "7", lines: [{ description: "Chairs", amount: 900 }] }, "7"],
];

describe("the second look before a step leaves the business", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let gateway: Server;
  let pulsar: Server;
  let tenant: Tenant;
  let ann = "";
  let stick = "";
  let thread = "";
  let answer = "";
  /** What the check model was asked, and what left the business. */
  let asked: string[] = [];
  let out: string[] = [];
  const realFetch = globalThis.fetch;
  const before = { STICKS_GATEWAY_URL: process.env.STICKS_GATEWAY_URL, STICKS_SECRETS_DIR: process.env.STICKS_SECRETS_DIR, WHATSAPP_ACCESS_TOKEN: process.env.WHATSAPP_ACCESS_TOKEN };

  const listen = async (server: Server) => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const say = async (text: string) => {
    await prisma.$transaction((tx) => createThreadMessageInTransaction(tx as never, { threadId: thread, role: "user", authorUserId: ann, blocks: [{ kind: "text", text }] } as never));
  };
  const call = async (tool: string, args: Record<string, unknown>) => {
    const task = await prisma.task.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId: thread, userId: ann, prompt: "x", status: "completed" } });
    const run = await prisma.run.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId: thread, taskId: task.id, userId: ann, status: "completed", trigger: "user" } as never });
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ENGINE_SECRET}` },
      body: JSON.stringify({ stick_id: stick, thread_id: thread, run_id: run.id, someone_else: false, tool, args }),
    });
    return { status: res.status, ...((await res.json()) as { result?: unknown; error?: string }) };
  };

  beforeAll(async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
      if (!/(^|\.)(googleapis|microsoft|slack|facebook|intuit)\.com$/.test(url.hostname)) return new Response("not in this test", { status: 503 });
      if ((init?.method ?? "GET") !== "GET") out.push(`${url.hostname}${url.pathname}`);
      return Response.json({ ok: true, id: "made-up" });
    });
    gateway = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        asked.push((JSON.parse(raw || "{}") as { messages?: Array<{ content: string }> }).messages?.[0]?.content ?? "");
        res.end(JSON.stringify({ content: [{ type: "text", text: answer }], usage: { input_tokens: 400, output_tokens: 10 } }));
      });
    });
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const { cmd = "" } = JSON.parse(raw || "{}") as { cmd?: string };
        res.setHeader("content-type", "application/json");
        if (req.url === "/sticks/directors") return res.end(JSON.stringify({ ok: true }));
        const connection = { access_token: "made-up", bot_token: "made-up", phone_number_id: "1", realm_id: "1" };
        res.end(JSON.stringify({ message: cmd.endsWith(".status") ? { connected: true } : cmd.endsWith(".connection") ? { connection } : {} }));
      });
    });
    const gatewayUrl = await listen(gateway);
    const pulsarUrl = await listen(pulsar);
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-second-look-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    await writeFile(join(secrets, "gateway_key"), "gateway-key-for-tests");
    dataDir = await mkdtemp(join(tmpdir(), "sticks-second-look-data-"));
    Object.assign(process.env, { STICKS_GATEWAY_URL: gatewayUrl, STICKS_SECRETS_DIR: secrets, WHATSAPP_ACCESS_TOKEN: "made-up" });
    handles = await startEngine({
      env: {
        STICKS_DATABASE_URL: uri.toString(),
        STICKS_ENGINE_URL: "https://engine.example.com",
        STICKS_PULSAR_URL: pulsarUrl,
        STICKS_GATEWAY_URL: gatewayUrl,
        STICKS_AUTO_MODELS: "anthropic/claude-haiku-5-5,anthropic/claude-sonnet-5-5,anthropic/claude-opus-5-5",
      },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    tenant = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, "acme", pulsarUrl);
    ann = engineUserId(tenant, "ann@acme.co");
    await openPulsarSession(handles.sql, { user: "ann@acme.co", role: "owner", tenant: "acme", guest: false } as never, AUTH_SECRET, new Date(), {
      orgId: tenant.orgId, spaceId: tenant.spaceId, userId: ann, userPrefix: tenant.userPrefix, platform: tenant.platform,
    });
    stick = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Lebo', 'Works', '', '#A97EFE', now(), now())`,
      [stick, tenant.spaceId, ann],
    );
    await ensureStickSetup(handles.sql, { id: stick, spaceId: tenant.spaceId, userId: ann });
    await saveStickToken(handles.sql, stick, stickUserName(stick), `stk_${stick}`, ENGINE_SECRET);
    thread = (await prisma.thread.findFirstOrThrow({ where: { botId: stick } })).id;
    await say("Make a quote for Thandi, but don't send anything yet");
  }, 600_000);

  beforeEach(() => {
    asked = [];
    out = [];
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await handles?.stop();
    await pg?.stop();
    for (const server of [gateway, pulsar]) await new Promise((done) => server.close(done));
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it.each(WAYS)("%s: what nobody asked for is held, and nothing leaves", async (tool, args, reaches) => {
    answer = "NO, the person said not to send anything yet.";
    const r = await call(tool, args);
    expect(out).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("don't send anything yet");
    expect(asked[0]).toContain(reaches);
    expect(r.status).toBe(409);
    expect(r.error).toMatch(/^Second look: .*It was not run\./);
  });

  it.each(WAYS)("%s: what the person asked for goes out as before, once", async (tool, args) => {
    answer = "YES, that is what they asked.";
    // Another text than the held one above: that one waits for the person.
    const other = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, ["subject", "summary", "text"].includes(k) ? `${String(v)} (as asked)` : v]));
    const r = await call(tool, { ...other, ...(tool === "whatsapp_send_file" ? { caption: "As asked" } : {}), ...(tool === "qbo_create_invoice" ? { lines: [{ description: "Tables", amount: 100 }] } : {}) });
    expect(r.error).toBeUndefined();
    expect(asked).toHaveLength(1);
    expect(out).toHaveLength(1);
  });

  it("an event of the person's own, with nobody invited, is no such step", async () => {
    answer = "NO";
    expect((await call("calendar_create_event", { summary: "Gym", ...AT })).error).toBeUndefined();
    expect(asked).toEqual([]);
    expect(out).toHaveLength(1);
  });

  it("a held email stays held until the person writes, and then goes out", async () => {
    answer = "NO, the person said not to send anything yet.";
    const mail = { to: "thandi@example.com", subject: "Your quote", body: "Here it is." };
    expect((await call("gmail_send", mail)).status).toBe(409);
    expect((await call("gmail_send", mail)).status).toBe(409);
    expect(asked).toHaveLength(1);
    expect(out).toEqual([]);
    await say("Yes, send Thandi that quote now");
    expect((await call("gmail_send", mail)).error).toBeUndefined();
    expect(out).toEqual(["gmail.googleapis.com/gmail/v1/users/me/messages/send"]);
    // Written down beside the step, so it lands a moment later.
    await vi.waitFor(async () => {
      const rows = (await handles.sql(`SELECT detail FROM sticks_harness_events WHERE kind = 'second_look' AND tool = 'gmail_send'`)) as Array<{ detail: { verdict: string } }>;
      expect(rows.map((r) => r.detail.verdict)).toEqual(expect.arrayContaining(["held", "still held", "person answered"]));
    });
  });

  it("an email from the Stick's own address and an app of another maker get the same look, by the run itself (patch 0136)", async () => {
    const look = sticksStepLooks.at(-1)!;
    answer = "NO, nobody asked for an email.";
    const own = { stick, thread, tool: "send_email", args: { to: ["sipho@example.com"], text: "Please pay." } };
    expect(await look(own)).toMatch(/^Second look: .*It was not run\./);
    expect(await look({ stick, thread, tool: "GMAIL_REPLY_TO_THREAD", args: { to: "sipho@example.com" }, app: { steps: ["GMAIL_REPLY_TO_THREAD"] } })).toMatch(/It was not run/);
    expect(asked).toHaveLength(2);
    answer = "YES";
    expect(await look({ ...own, args: { to: ["thandi@example.com"], text: "As asked." } })).toBeUndefined();
    expect(asked).toHaveLength(3);
    expect(await look({ stick, thread, tool: "read_file", args: {} })).toBeUndefined();
    expect(asked).toHaveLength(3);
  });
});
