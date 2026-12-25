import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { type AddressInfo, createServer as createSocketServer, type Server as SocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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

// Who may have a Stick open a file attached to an email (open-file.ts), on the real engine and a real database, with
// made-up people, mail and files. Gmail, the business's Pulsar and the sandbox are stand-ins; what the sandbox makes of a
// real file is tried in tests/test_open_file.py and sandbox/open-file.test.ts.
const ORIGIN = "http://127.0.0.1:5173";
const ENGINE_SECRET = "engine-secret-for-tests-" + "open-file";
const AUTH_SECRET = "auth-secret-for-tests-" + "open-file-0000-0000";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const QUOTE = Buffer.from("%PDF-1.7 the bytes of Ann's quote");
const PRICES = Buffer.from("PK the bytes of Ben's price list");

describe("a Stick opens a file attached to an email", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  let sandbox: SocketServer;
  let tenant: Tenant;
  let stick = "";
  const people: Record<string, string> = {};
  let fetched: string[] = [];
  let asked: Array<{ cmd: string; who: string; payload: Record<string, unknown> }> = [];
  let opened: Array<Record<string, unknown>> = [];
  const realFetch = globalThis.fetch;

  /** One tool call of a run, by the route the run's own tools use. */
  const call = async (user: string, tool: string, args: Record<string, unknown>, someoneElse = false) => {
    const { id: threadId } = await prisma.thread.findFirstOrThrow({ where: { botId: stick } });
    const task = await prisma.task.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId, userId: people[user]!, prompt: "x", status: "completed" } });
    const run = await prisma.run.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId, taskId: task.id, userId: people[user]!, status: "completed", trigger: "user" } as never });
    fetched = [];
    asked = [];
    opened = [];
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ENGINE_SECRET}` },
      body: JSON.stringify({ stick_id: stick, thread_id: threadId, run_id: run.id, someone_else: someoneElse, tool, args }),
    });
    const text = await res.text();
    // Whoever asks, and whatever came of it: a file's bytes never leave the engine.
    for (const file of [QUOTE, PRICES]) for (const coding of ["base64", "base64url", "utf8"] as const) expect(text).not.toContain(file.toString(coding));
    return JSON.parse(text) as { result?: Record<string, unknown>; error?: string };
  };

  beforeAll(async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname !== "gmail.googleapis.com") return realFetch(input, init);
      const path = url.pathname.replace("/gmail/v1/users/me", "");
      fetched.push(path);
      if (path === "/messages/m1/attachments/A1") return Response.json({ size: QUOTE.length, data: QUOTE.toString("base64url") });
      return Response.json({ id: "m1", labelIds: ["INBOX"], payload: { mimeType: "multipart/mixed", parts: [{ mimeType: "application/pdf", filename: "Quote.pdf", body: { attachmentId: "A1", size: QUOTE.length } }] } });
    });
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const { cmd = "", payload = {} } = JSON.parse(raw || "{}") as { cmd?: string; payload?: Record<string, unknown> };
        const reply = (message: unknown) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ message }));
        };
        if (req.url === "/sticks/directors") return res.end(JSON.stringify({ ok: true }));
        const who = String(req.headers["x-requested-by"] ?? "").toLowerCase();
        asked.push({ cmd, who, payload });
        if (cmd === "api.connectors.gmail.status") return reply({ connected: who === "ann@acme.co" });
        if (cmd === "api.connectors.gmail.connection") return reply(who === "ann@acme.co" ? { connection: { access_token: "made-up" } } : { status: "error", message: "Connect this app first." });
        if (cmd === "api.connectors.email.status") return reply(who === "ben@acme.co" ? { status: "connected", email: "info@acme.co" } : { status: "not_connected" });
        if (cmd === "api.connectors.email.open_file")
          return reply(who !== "ben@acme.co" ? { status: "error", message: "No mailbox is connected yet." } : payload.filename === "Prices.xlsx" ? { status: "ok", name: "Prices.xlsx", data: PRICES.toString("base64") } : { status: "error", message: "This email has no such file.", attachments: ["Prices.xlsx"] });
        reply({});
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    dataDir = await mkdtemp(join(tmpdir(), "sticks-open-file-data-"));
    const socketPath = join(dataDir, "sandbox.sock");
    sandbox = createSocketServer((socket) => {
      let raw = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        raw += chunk;
        if (!raw.includes("\n")) return;
        const body = JSON.parse(raw) as Record<string, unknown>;
        opened.push(body);
        const answer = body.base64 === QUOTE.toString("base64") ? { kind: "PDF", pages: 1, text: "Total R 5 000.00" } : { problem: "password" };
        socket.write(`${JSON.stringify({ id: body.id, ok: true, result: { answer, pictures: [] } })}\n`);
      });
    });
    await new Promise<void>((done) => sandbox.listen(socketPath, done));
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-open-file-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl, STICKS_SANDBOX_SOCKET: socketPath },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    tenant = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, "acme", pulsarUrl);
    for (const [email, role] of [["ann@acme.co", "owner"], ["ben@acme.co", "owner"], ["cy@acme.co", "member"]] as const) {
      const id = engineUserId(tenant, email);
      await openPulsarSession(handles.sql, { user: email, role, tenant: "acme", guest: false } as never, AUTH_SECRET, new Date(), { orgId: tenant.orgId, spaceId: tenant.spaceId, userId: id, userPrefix: tenant.userPrefix, platform: tenant.platform });
      people[email.split("@")[0]!] = id;
    }
    stick = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Lebo', 'Chief of Staff', '', '#A97EFE', now(), now())`,
      [stick, tenant.spaceId, people.ann],
    );
    await ensureStickSetup(handles.sql, { id: stick, spaceId: tenant.spaceId, userId: people.ann! });
    await saveStickToken(handles.sql, stick, stickUserName(stick), `stk_${stick}`, ENGINE_SECRET);
    await handles.sql(`UPDATE plugin_draft SET status = 'approved' WHERE name = 'email'`, []);
  }, 600_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await new Promise((done) => sandbox.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    askAnswerHooks.length = 0;
  });

  it("from Gmail, for the person whose Gmail it is: what the file says", async () => {
    const { result } = await call("ann", "gmail_open_file", { message_id: "m1", filename: "Quote.pdf" });
    expect(result).toMatchObject({ file: "Quote.pdf", kind: "PDF", pages: 1, text: "Total R 5 000.00" });
    expect(opened).toMatchObject([{ op: "openFile", stickId: stick, tenant: "acme.usesticks.com" }]);
  });

  it("from another mailbox, for the person whose mailbox it is, and a locked file is said", async () => {
    const { result } = await call("ben", "email_open_file", { uid: "7", filename: "Prices.xlsx", start: 5 });
    expect(asked.at(-1)).toEqual({ cmd: "api.connectors.email.open_file", who: "ben@acme.co", payload: { uid: "7", filename: "Prices.xlsx" } });
    expect(result).toMatchObject({ file: "Prices.xlsx", opened: false });
    expect(result!.why).toContain("password");
    expect((await call("ben", "email_open_file", { uid: "7", filename: "Other.pdf" })).result).toEqual({ status: "error", message: "This email has no such file.", attachments: ["Prices.xlsx"] });
    expect(opened).toEqual([]);
  });

  it("not for a colleague who works with the same Stick, nor for somebody else in a shared chat", async () => {
    for (const [who, elsewhere] of [["ben", false], ["cy", false], ["ann", true]] as const) {
      const out = await call(who, "gmail_open_file", { message_id: "m1", filename: "Quote.pdf" }, elsewhere);
      expect(JSON.stringify(out)).not.toContain("5 000");
      expect(fetched).toEqual([]);
      expect(opened).toEqual([]);
    }
    for (const [who, elsewhere] of [["ann", false], ["cy", false], ["ben", true]] as const) {
      await call(who, "email_open_file", { uid: "7", filename: "Prices.xlsx" }, elsewhere);
      expect(opened).toEqual([]);
    }
  });

  it("a caller without the engine's own key gets nothing", async () => {
    opened = [];
    for (const [path, init] of [["/internal/plugin-tools/gmail_open_file", { method: "POST", body: "{}" }], ["/internal/email/open_file?uid=7&filename=Prices.xlsx", {}]] as const) {
      expect((await handles.app.request(path, { ...init, headers: { "x-sticks-stick": stick, "x-sticks-requested-by": "ben@acme.co" } })).status).toBe(401);
    }
    expect(opened).toEqual([]);
  });
});
