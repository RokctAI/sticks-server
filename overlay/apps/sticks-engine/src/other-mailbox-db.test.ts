import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { type AddressInfo, createServer as createSocketServer, type Server as SocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { forgetConnectedApps } from "./connected-apps.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { NOT_OPEN, saveSitePlan } from "./features.js";
import { openPulsarSession } from "./pulsar-session.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { stickUserName } from "./pulsar-signing.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { ensureStickSetup } from "./stick-setup.js";
import { toolsOf } from "./stick-tools.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// A mailbox other than Gmail or Microsoft 365, and a receipt a person uploaded (agent queue item 1011), on the real
// engine and a real database, with nothing switched on by hand. The people, mail and files are made up. Pulsar is a
// stand-in with the rules of the real one: a mailbox opens for the person it belongs to and for nobody else (core
// connector_access.py), and documents are read for a Stick that may change invoices (core parsers_api.py).
const ORIGIN = "http://127.0.0.1:5173";
const ENGINE_SECRET = "engine-secret-for-tests-" + "other-mailbox";
const AUTH_SECRET = "auth-secret-for-tests-" + "other-mailbox-0000-0000";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const RECEIPT = Buffer.from("%PDF-1.7 the bytes of Ann's receipt");
const MAIL = toolsOf("email");
const DOCUMENTS = toolsOf("pulsar-documents");

type Business = { tenant: Tenant; stick: string; people: Record<string, string> };

describe("another mailbox and an uploaded receipt, with nothing switched on by hand", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  let computers: SocketServer;
  const at: Record<string, Business> = {};
  /** Whose mailbox is connected, in which business. */
  const mailboxes = new Set(["acme ann@acme.co", "globex gugu@globex.co"]);
  /** What stands on each Stick's own computer. */
  const files: Record<string, Record<string, Buffer>> = {};
  let books = true;
  let asked: Array<{ business: string; cmd: string; who: string; payload: Record<string, unknown> }> = [];

  const signUp = async (name: string, people: Record<string, string>): Promise<void> => {
    const tenant = await registerTenant(handles.sql, { tenant: name, site: `${name}.usesticks.com`, company: name, publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, name, `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`);
    const b: Business = { tenant, stick: randomUUID(), people: {} };
    for (const [person, role] of Object.entries(people)) {
      b.people[person] = engineUserId(tenant, person);
      await openPulsarSession(handles.sql, { user: person, role, tenant: name, guest: false } as never, AUTH_SECRET, new Date(), { orgId: tenant.orgId, spaceId: tenant.spaceId, userId: b.people[person]!, userPrefix: tenant.userPrefix, platform: tenant.platform });
    }
    const owner = Object.values(b.people)[0]!;
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Lebo', 'Chief of Staff', '', '#A97EFE', now(), now())`,
      [b.stick, tenant.spaceId, owner],
    );
    await ensureStickSetup(handles.sql, { id: b.stick, spaceId: tenant.spaceId, userId: owner });
    await saveStickToken(handles.sql, b.stick, stickUserName(b.stick), `stk_${b.stick}`, ENGINE_SECRET);
    at[name] = b;
  };
  const runOf = async (b: Business, person: string) => {
    const { id: threadId } = await prisma.thread.findFirstOrThrow({ where: { botId: b.stick } });
    const where = { spaceId: b.tenant.spaceId, botId: b.stick, threadId, userId: b.people[person]!, status: "completed" };
    const task = await prisma.task.create({ data: { ...where, prompt: "x" } as never });
    return prisma.run.create({ data: { ...where, taskId: task.id, trigger: "user" } as never });
  };
  const call = async (b: Business, person: string, tool: string, args: Record<string, unknown>, more: { someoneElse?: boolean; key?: string } = {}) => {
    const run = await runOf(b, person);
    asked = [];
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${more.key ?? ENGINE_SECRET}` },
      body: JSON.stringify({ stick_id: b.stick, thread_id: run.threadId, run_id: run.id, someone_else: more.someoneElse ?? false, tool, args }),
    });
    const text = await res.text();
    expect(text).not.toContain(RECEIPT.toString("base64"));
    return { status: res.status, text, ...(JSON.parse(text) as { result?: { message?: Record<string, unknown> }; error?: string }) };
  };
  /** Which of these tools the run is offered. */
  const offered = async (b: Business, person: string, tools: string[], someoneElse = false) => {
    forgetConnectedApps();
    const run = await runOf(b, person);
    const q = new URLSearchParams({ stick: b.stick, run: run.id, someone_else: someoneElse ? "1" : "0" });
    const res = await handles.app.request(`/internal/stick-tools/hidden?${q}`, { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    const { hidden } = (await res.json()) as { hidden: string[] };
    return tools.filter((tool) => !hidden.includes(tool));
  };

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const reply = (message: unknown, status = 200) => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(status === 200 ? { message } : { error: message }));
        };
        if (req.url === "/sticks/directors") return res.end(JSON.stringify({ ok: true }));
        const { cmd = "", payload = {} } = JSON.parse(raw || "{}") as { cmd?: string; payload?: Record<string, unknown> };
        // Whose Stick calls comes from its own key, and who asked from the signed header; never from the call's words.
        const business = Object.keys(at).find((name) => String(req.headers.authorization ?? "").includes(`stk_${at[name]!.stick}`)) ?? "";
        const who = String(req.headers["x-requested-by"] ?? "").toLowerCase();
        if (/^api\.(connectors\.email\.(?!status)|documents)/.test(cmd)) asked.push({ business, cmd, who, payload });
        const mine = mailboxes.has(`${business} ${who}`);
        if (cmd === "api.connectors.email.status") return reply(mine ? { status: "connected", email: who } : { status: "not_connected" });
        if (cmd === "api.connectors.gmail.status") return reply({ connected: false });
        if (cmd.startsWith("api.connectors.email.")) {
          if (!who) return reply({ status: "error", message: "Nobody asked for this, so no mailbox is opened." });
          if (!mine) return reply({ status: "error", message: "No mailbox is connected yet." });
          return reply({ status: "ok", subject: `Private to ${who}`, body: "The gate code is 4711" });
        }
        if (cmd === "api.documents.parse") {
          if (!books) return reply("Reading documents is for finance and lending roles.", 403);
          return reply({ type: payload.type, ok: payload.file_base64 === RECEIPT.toString("base64"), fields: [{ key: "total", value: "115.00" }], rows: [{ description: "Pine" }], record: { checks_failed: [] } });
        }
        reply({});
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    dataDir = await mkdtemp(join(tmpdir(), "sticks-other-mailbox-data-"));
    const socketPath = join(dataDir, "sandbox.sock");
    computers = createSocketServer((socket) => {
      let raw = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        raw += chunk;
        if (!raw.includes("\n")) return;
        const { id, op, stickId, path } = JSON.parse(raw) as { id: string; op: string; stickId: string; path: string };
        const file = op === "readBytes" ? files[stickId]?.[path] : undefined;
        socket.write(`${JSON.stringify(file ? { id, ok: true, result: { base64: file.toString("base64") } } : { id, ok: false, error: "no such file" })}\n`);
      });
    });
    await new Promise<void>((done) => computers.listen(socketPath, done));
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-other-mailbox-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`, STICKS_SANDBOX_SOCKET: socketPath },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    await signUp("acme", { "ann@acme.co": "owner", "ben@acme.co": "owner" });
    await signUp("globex", { "gugu@globex.co": "owner" });
    files[at.acme!.stick] = { "attachments/r1.pdf": RECEIPT };
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await new Promise((done) => computers.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    askAnswerHooks.length = 0;
  });

  it("the email tools are there for whoever connected a mailbox, and for nobody else", async () => {
    const tools = [...MAIL, "track_email"];
    expect(await offered(at.acme!, "ann@acme.co", tools)).toEqual(tools);
    expect(await offered(at.acme!, "ben@acme.co", tools)).toEqual([]);
    expect(await offered(at.acme!, "ann@acme.co", MAIL, true)).toEqual([]);
  });

  it("a Stick reads the mailbox of the person who asks, never a colleague's, another business's or for somebody else in a shared chat", async () => {
    const read = await call(at.acme!, "ann@acme.co", "email_read", { uid: "7" });
    expect(read.result?.message ?? read.result).toMatchObject({ subject: "Private to ann@acme.co" });
    expect(asked).toEqual([{ business: "acme", cmd: "api.connectors.email.read", who: "ann@acme.co", payload: { uid: "7" } }]);
    for (const [b, person, someoneElse] of [[at.acme!, "ben@acme.co", false], [at.acme!, "ann@acme.co", true]] as const) {
      // Naming the mailbox's owner in the call changes nothing.
      const out = await call(b, person, "email_read", { uid: "7", requested_by: "ann@acme.co", "x-sticks-requested-by": "ann@acme.co" }, { someoneElse });
      expect(out.text).not.toContain("4711");
    }
    const theirs = await call(at.globex!, "gugu@globex.co", "email_read", { uid: "7", stick_id: at.acme!.stick });
    expect(theirs.text).toContain("Private to gugu@globex.co");
    expect(theirs.text).not.toContain("ann@acme.co");
  });

  it("a receipt a person uploaded is read by its path, and its bytes go to the business's own Pulsar only", async () => {
    expect(await offered(at.acme!, "ben@acme.co", DOCUMENTS)).toEqual(DOCUMENTS);
    // The second is how a run names it on the computer that the Sticks of a space share (patch 0120).
    for (const file of ["attachments/r1.pdf", `bots/${at.acme!.stick}/attachments/r1.pdf`]) {
      const out = await call(at.acme!, "ann@acme.co", "documents_parse", { type: "receipt", file });
      expect(out.result?.message).toEqual({ type: "receipt", ok: true, fields: [{ key: "total", value: "115.00" }], rows: [{ description: "Pine" }], rows_in_all: 1, checks_failed: [] });
      expect(asked).toEqual([{ business: "acme", cmd: "api.documents.parse", who: "ann@acme.co", payload: { type: "receipt", file_base64: RECEIPT.toString("base64"), kind: "pdf" } }]);
    }
  });

  it("another business can't read it, and a Stick that may not change invoices is told so", async () => {
    const out = await call(at.globex!, "gugu@globex.co", "documents_parse", { type: "receipt", file: "attachments/r1.pdf", stick_id: at.acme!.stick });
    expect(out).toMatchObject({ status: 400, error: expect.stringContaining("There is no file attachments/r1.pdf") });
    expect(asked).toEqual([]);
    books = false;
    const refused = await call(at.acme!, "ann@acme.co", "documents_parse", { type: "receipt", file: "attachments/r1.pdf" });
    books = true;
    expect(refused).toMatchObject({ status: 403, error: expect.stringContaining("for finance and lending roles") });
  });

  it("a caller without the engine's own key gets nothing", async () => {
    for (const [tool, args] of [["email_read", { uid: "7" }], ["documents_parse", { type: "receipt", file: "attachments/r1.pdf" }]] as const) {
      expect((await call(at.acme!, "ann@acme.co", tool, args, { key: "a-guess" })).status).toBe(401);
    }
    const as = { "x-sticks-stick": at.acme!.stick, "x-sticks-requested-by": "ann@acme.co", "content-type": "application/json" };
    expect((await handles.app.request("/internal/email/read?uid=7", { headers: as })).status).toBe(401);
    expect((await handles.app.request("/internal/pulsar/documents/parse", { method: "POST", headers: as, body: JSON.stringify({ type: "receipt", file: "attachments/r1.pdf" }) })).status).toBe(401);
    expect(asked).toEqual([]);
  });

  it("an area that the plan's list leaves out is refused, and never called an upgrade; with no list Pulsar answers", async () => {
    const change = { area: "projects", doctype: "Project", name: "PROJ-0001", fields: { status: "Completed" } };
    await saveSitePlan(handles.sql, "globex.usesticks.com", { allowed_plugins: ["email", "pulsar-crm"] });
    for (const tool of ["pulsar_update", "pulsar_get"]) expect(await call(at.globex!, "gugu@globex.co", tool, change)).toMatchObject({ status: 403, error: NOT_OPEN });
    await saveSitePlan(handles.sql, "globex.usesticks.com", { allowed_plugins: null });
    for (const tool of ["pulsar_update", "pulsar_get"]) expect((await call(at.globex!, "gugu@globex.co", tool, change)).text).not.toMatch(/plan|upgrade/);
  });

  it("a business whose plan has neither is not offered the tools, and a call is refused", async () => {
    await saveSitePlan(handles.sql, "globex.usesticks.com", { allowed_plugins: ["pulsar-crm"] });
    expect(await offered(at.globex!, "gugu@globex.co", [...MAIL, ...DOCUMENTS, "track_email"])).toEqual([]);
    expect(await call(at.globex!, "gugu@globex.co", "email_read", { uid: "7" })).toMatchObject({ status: 403 });
    expect(await call(at.globex!, "gugu@globex.co", "documents_parse", { type: "receipt", text: "Total 10" })).toMatchObject({ status: 403 });
    expect(asked).toEqual([]);
    expect(await offered(at.acme!, "ann@acme.co", [...MAIL, ...DOCUMENTS])).toEqual([...MAIL, ...DOCUMENTS]);
  });
});
