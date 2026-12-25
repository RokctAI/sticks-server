import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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

// The emails Sticks wait for (mail-tracking.ts), on the real engine and a real database, with made-up people and mail. Gmail
// and the business's Pulsar are stand-ins that know as much as the engine asks of them.
const ORIGIN = "http://127.0.0.1:5173";
const ENGINE_SECRET = "engine-secret-for-tests-" + "mail-tracking";
const AUTH_SECRET = "auth-secret-for-tests-" + "mail-tracking-0000-0000";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

type Mail = { id: string; threadId: string; from: string; subject: string; at: number; labels?: string[]; auto?: boolean; body?: string };
type Sees = { waiting: Array<{ id: string; stick: string; stick_name: string; app: string; who: string; subject: string; since: string }> };

describe("the emails Sticks wait for", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  let tenant: Tenant;
  let stick = "";
  const people: Record<string, { id: string; bearer: string }> = {};
  /** Ann's Gmail and Ben's other mailbox. */
  let inbox: Mail[] = [];
  let opened: string[] = [];
  let sent = 0;
  let imap: Array<Record<string, unknown>> = [];
  let asked: Array<{ cmd: string; who: string; payload: Record<string, unknown> }> = [];
  let papers: Array<Record<string, unknown>> = [];
  let settled: string[] = [];
  const realFetch = globalThis.fetch;

  const gmail = (url: URL, init?: RequestInit): Response => {
    const path = url.pathname.replace("/gmail/v1/users/me", "");
    if (path === "/messages/send") {
      const raw = Buffer.from((JSON.parse(String(init?.body)) as { raw: string }).raw, "base64url").toString("utf8");
      const id = `ab12cd${String(++sent).padStart(4, "0")}`;
      inbox.push({ id, threadId: id, from: "ann@acme.co", subject: /Subject: (.*)/.exec(raw)![1]!, at: Date.now(), labels: ["SENT"] });
      return Response.json({ id, threadId: id, labelIds: ["SENT"] });
    }
    const one = /^\/messages\/([^/]+)$/.exec(path)?.[1];
    if (one) {
      const m = inbox.find((x) => x.id === one);
      if (!m) return new Response("gone", { status: 404 });
      if (url.searchParams.get("format") === "full") opened.push(one);
      const headers = [["From", m.from], ["Subject", m.subject], ...(m.auto ? [["Auto-Submitted", "auto-replied"]] : [])].map(([name, value]) => ({ name, value }));
      return Response.json({ id: m.id, threadId: m.threadId, labelIds: m.labels ?? ["INBOX"], internalDate: String(m.at), payload: { mimeType: "text/plain", headers, body: { data: Buffer.from(m.body ?? "Hi").toString("base64url") } } });
    }
    const q = url.searchParams.get("q") ?? "";
    const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0) * 1000;
    const senders = [...q.matchAll(/from:([^\s}]+)/g)].map((m) => m[1]);
    const hits = inbox.filter((m) => m.at >= after && (!q.includes("-in:sent") || !m.labels?.includes("SENT")) && (!senders.length || senders.some((s) => m.from.includes(s!))));
    return Response.json(hits.length ? { messages: hits.map(({ id, threadId }) => ({ id, threadId })) } : { resultSizeEstimate: 0 });
  };

  const chatOf = async (bot = stick) => prisma.thread.findFirstOrThrow({ where: { botId: bot } });
  const runOf = async (user: string, more: Record<string, unknown> = {}) => {
    const { id: threadId } = await chatOf();
    const task = await prisma.task.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId, userId: user, prompt: "x", status: "completed" } });
    return (await prisma.run.create({ data: { spaceId: tenant.spaceId, botId: stick, threadId, taskId: task.id, userId: user, status: "completed", trigger: "user", ...more } as never })).id;
  };
  /** One tool call of a run, by the route the run's own tools use. */
  const call = async (runId: string, tool: string, args: Record<string, unknown>) => {
    const { id } = await chatOf();
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ENGINE_SECRET}` },
      body: JSON.stringify({ stick_id: stick, thread_id: id, run_id: runId, someone_else: false, tool, args }),
    });
    return (await res.json()) as { result?: Record<string, unknown>; error?: string };
  };
  const look = async (key = ENGINE_SECRET) => handles.app.request("/internal/mail-tracking/look", { method: "POST", headers: { authorization: `Bearer ${key}` } });
  const list = async (who: string | undefined, app?: string) => {
    const res = await handles.app.request(`/internal/mail-tracking${app ? `?app=${app}` : ""}`, { headers: { origin: ORIGIN, ...(who ? { authorization: `Bearer ${people[who]!.bearer}` } : {}) } });
    return { status: res.status, waiting: ((await res.json()) as Sees).waiting };
  };
  const stop = async (who: string, id: string) =>
    (await handles.app.request("/internal/mail-tracking", { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${people[who]!.bearer}` }, body: JSON.stringify({ stop: id }) })).status;
  const woken = async () => prisma.run.findMany({ where: { botId: stick, trigger: "follow_up" }, orderBy: { createdAt: "asc" }, include: { task: true } });
  const said = async () => (await prisma.message.findMany({ where: { thread: { botId: stick } }, orderBy: { seq: "asc" } })).map((m) => JSON.stringify(m.blocks));
  /** As if it was sent 31 days ago. */
  const age = (id: string) => handles.sql(`UPDATE sticks_mail_tracking SET since = since - interval '31 days', until = until - interval '31 days' WHERE id = $1`, [id]);
  const rows = async () => (await handles.sql(`SELECT * FROM sticks_mail_tracking ORDER BY since, id`)) as Array<Record<string, unknown> & { id: string; state: string; ask_run: string; ask_message: string; judge_run: string }>;
  /** The judging run has ended. How long a real one waits its turn in the chat is not what is tried here. */
  const judged = async () => handles.sql(`UPDATE sticks_mail_tracking SET judge_run = $1 WHERE state = 'judging'`, [await runOf(people.ann!.id)]);
  const tap = async (who: string, answer: string) => {
    const row = (await rows()).find((r) => r.state === "asked")!;
    const input = { spaceId: tenant.spaceId, runId: row.ask_run, messageId: row.ask_message, answeredByUserId: people[who]!.id, answer };
    for (const hook of askAnswerHooks) if (await hook(input as never)) return true;
    return false;
  };
  const signIn = async (email: string, role: string) => {
    const id = engineUserId(tenant, email);
    const session = await openPulsarSession(handles.sql, { user: email, role, tenant: "acme", guest: false } as never, AUTH_SECRET, new Date(), {
      orgId: tenant.orgId, spaceId: tenant.spaceId, userId: id, userPrefix: tenant.userPrefix, platform: tenant.platform,
    });
    people[email.split("@")[0]!] = { id, bearer: session.bearer };
  };

  beforeAll(async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return url.hostname === "gmail.googleapis.com" ? gmail(url, init) : realFetch(input, init);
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
        if (cmd === "api.connectors.email.send") return reply({ status: "sent", to: payload.to, subject: payload.subject, message_id: "<q1@acme.co>", attachments: [] });
        if (cmd === "api.connectors.email.incoming") return reply({ status: "ok", messages: payload.cursor ? imap : [], cursor: { validity: 1, next: 9 } });
        if (cmd === "api.erp.by_hand.sent") return reply({ now: "2026-12-25 12:00:00", sent: payload.since ? papers : [], settled });
        reply({});
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-mail-tracking-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-mail-tracking-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    tenant = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, "acme", pulsarUrl);
    await signIn("ann@acme.co", "owner");
    await signIn("ben@acme.co", "owner");
    await signIn("cy@acme.co", "member");
    stick = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Lebo', 'Chief of Staff', '', '#A97EFE', now(), now())`,
      [stick, tenant.spaceId, people.ann!.id],
    );
    await ensureStickSetup(handles.sql, { id: stick, spaceId: tenant.spaceId, userId: people.ann!.id });
    await saveStickToken(handles.sql, stick, stickUserName(stick), `stk_${stick}`, ENGINE_SECRET);
    // The days these tests run on are not always working days.
    await handles.sql(`INSERT INTO sticks_duty (bot_id, always_on) VALUES ($1, true) ON CONFLICT (bot_id) DO UPDATE SET always_on = true`, [stick]);
    await handles.sql(`UPDATE plugin_draft SET status = 'approved' WHERE name = 'email'`, []);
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

  it("a sent email is waited for, and its answer wakes the Stick in the same chat to go on with that work", async () => {
    const run = await runOf(people.ann!.id);
    const { result } = await call(run, "gmail_send", { to: "Venda Tiles <venda@tiles.co>", subject: "Price for the floor", body: "What do 40 square metres cost?" });
    expect(result).toMatchObject({ threadId: "ab12cd0001" });
    expect(result!.tracking).toMatch(/waited for by itself for 30 days/);
    expect((await list("ann")).waiting).toMatchObject([{ stick, stick_name: "Lebo", app: "gmail", who: "Venda Tiles", subject: "Price for the floor" }]);

    // Other mail, and an "out of office", cost nothing and wake nobody.
    inbox.push({ id: "aa01", threadId: "aa01", from: "shop@sale.co", subject: "Sale", at: Date.now() + 1000 }, { id: "aa02", threadId: "ab12cd0001", from: "venda@tiles.co", subject: "Away", at: Date.now() + 1000, auto: true });
    expect(await (await look()).json()).toEqual({ looked: 1, woken: 0 });
    expect(await woken()).toHaveLength(0);

    inbox.push({ id: "aa03", threadId: "ab12cd0001", from: "Venda <venda@tiles.co>", subject: "Re: Price for the floor", at: Date.now() + 1000, body: "R 9,000. Shall we deliver on Monday?" });
    expect(await (await look()).json()).toEqual({ looked: 1, woken: 1 });
    const [next] = await woken();
    expect(next).toMatchObject({ threadId: (await chatOf()).id, userId: people.ann!.id });
    expect(next!.task.prompt).toContain("gmail_read, message_id aa03");
    expect((await list("ann")).waiting).toEqual([]);
    // Looking opened no email. The Stick opens it now, in Ann's name, as the run that sent it could.
    expect(opened).toEqual([]);
    expect((await call(next!.id, "gmail_read", { message_id: "aa03" })).result).toMatchObject({ body: "R 9,000. Shall we deliver on Monday?" });
    // It is found once.
    expect(await (await look()).json()).toEqual({ looked: 0, woken: 0 });
  });

  it("each person sees and stops only what waits in their own mailbox", async () => {
    await call(await runOf(people.ann!.id), "gmail_send", { to: "bo@x.co", subject: "Hello", body: "Are you in?" });
    const [mine] = (await list("ann", "gmail")).waiting;
    expect((await list("ann", "email")).waiting).toEqual([]);
    expect((await list(undefined)).status).toBe(401);
    for (const other of ["ben", "cy"]) {
      expect((await list(other)).waiting, other).toEqual([]);
      expect(await stop(other, mine!.id), other).toBe(404);
    }
    expect((await look("wrong")).status).toBe(401);
    expect(await stop("ann", mine!.id)).toBe(200);
    expect((await list("ann")).waiting).toEqual([]);
  });

  it("another mailbox: the same, and only its own person's", async () => {
    asked = [];
    const run = await runOf(people.ben!.id);
    const { result } = await call(run, "email_send", { to: "cape@wood.co", subject: "Pine", body: "Is it in stock?" });
    expect(result).toMatchObject({ message: { status: "sent" } });
    expect(result!.tracking).toBeTruthy();
    const looks = () => asked.filter((a) => a.cmd === "api.connectors.email.incoming");
    expect(looks()).toEqual([{ cmd: "api.connectors.email.incoming", who: "ben@acme.co", payload: { message_ids: [], senders: [], subjects: [] } }]);
    imap = [{ uid: "9", message_id: "<a1@wood.co>", from: "Cape <cape@wood.co>", sender: "cape@wood.co", subject: "Re: Pine", answers: ["<q1@acme.co>"], auto: false, bounced: false }];
    const before = (await woken()).length;
    expect(await (await look()).json()).toMatchObject({ woken: 1 });
    expect(looks().at(-1)).toMatchObject({ who: "ben@acme.co", payload: { message_ids: ["<q1@acme.co>"], cursor: { validity: 1, next: 9 } } });
    const next = (await woken())[before]!;
    expect(next.userId).toBe(people.ben!.id);
    expect(next.task.prompt).toContain("email_read, uid 9");
    imap = [];
  });

  it("a sender the Stick did not write to, on its person's word; not in a check, and not without a mailbox", async () => {
    const run = await runOf(people.ann!.id);
    expect((await call(run, "track_email", { action: "start", from: "the bank" })).error).toMatch(/whole email address/);
    expect((await call(await runOf(people.cy!.id), "track_email", { action: "start", from: "loans@bank.co" })).error).toMatch(/no mailbox connected/);
    const { result } = await call(run, "track_email", { action: "start", from: "loans@bank.co", about: "Tell Ann what the bank says" });
    expect(result).toMatchObject({ waiting: [{ from: "loans@bank.co" }] });
    inbox.push({ id: "bb01", threadId: "bb01", from: "loans@bank.co", subject: "Your loan", at: Date.now() + 1000, auto: true });
    const before = (await woken()).length;
    await look();
    expect((await woken())[before]!.task.prompt).toContain("Tell Ann what the bank says");
    expect((await call(run, "track_email", { action: "list" })).result).toEqual({ waiting: [] });
  });

  it("after 30 days the Stick says which needed no answer, and the owner is asked about the rest", async () => {
    const run = await runOf(people.ann!.id);
    for (const [to, subject] of [["thanks@x.co", "Thank you"], ["Kobus <kobus@x.co>", "Can you deliver?"]]) await call(run, "gmail_send", { to, subject, body: "..." });
    for (const r of await rows()) await age(r.id);
    await look();
    const judging = await rows();
    expect(judging.map((r) => r.state)).toEqual(["judging", "judging"]);
    const judge = judging[0]!.judge_run;
    const thanks = (await list("ann")).waiting.find((w) => w.subject === "Thank you")!;
    expect((await call(judge, "track_email", { action: "stop", id: thanks.id })).result).toBeTruthy();
    await judged();
    await look();
    expect((await rows()).map((r) => r.state)).toEqual(["asked"]);
    const card = (await said()).filter((b) => b.includes("Kobus hasn't answered in 30 days"));
    expect(card).toHaveLength(1);
    for (const action of ["keep_waiting", "new_email", "stop_waiting"]) expect(card[0]).toContain(action);

    // Only Ann answers for her mailbox.
    expect(await tap("ben", "stop_waiting")).toBe(true);
    expect((await rows()).map((r) => r.state)).toEqual(["asked"]);
    expect(await tap("ann", "keep_waiting")).toBe(true);
    expect((await rows())[0]).toMatchObject({ state: "waiting", ask_run: null });
    expect(new Date((await rows())[0]!.until as string).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    // Asked again after another 30 days, she wants a new email: a new job for the Stick, and this waiting is over.
    await handles.sql(`UPDATE sticks_mail_tracking SET until = now() - interval '1 minute'`, []);
    await look();
    expect((await rows()).map((r) => r.state)).toEqual(["judging"]);
    await judged();
    await look();
    const before = (await woken()).length;
    expect(await tap("ann", "new_email")).toBe(true);
    expect((await woken())[before]!.task.prompt).toContain("send it with gmail_send, so that they see the draft");
    expect(await rows()).toEqual([]);
    expect((await said()).filter((b) => b.includes("Kobus hasn't answered") && b.includes('"status":"pending"'))).toEqual([]);
  });

  it("a quote mailed from the app is waited for in the mailbox its answers go to, until it is settled", async () => {
    const soon = () => handles.sql(`UPDATE sticks_mail_looks SET looked_at = looked_at - interval '1 hour' WHERE app = 'papers'`, []);
    papers = [{ id: "s1", name: "SAL-QTN-2026-00012", to: "zed@x.co", who: "Zed", subject: "Quote SAL-QTN-2026-00012 from Acme", at: "2026-12-25 12:01:00", by: "ann@acme.co", answers_to: "info@acme.co" }];
    await soon();
    await look();
    expect((await list("ben", "email")).waiting).toMatchObject([{ who: "Zed", subject: "Quote SAL-QTN-2026-00012 from Acme" }]);
    papers = [];
    settled = ["SAL-QTN-2026-00012"];
    await soon();
    await look();
    expect((await list("ben")).waiting).toEqual([]);
    settled = [];
  });

  it("somebody who left the business leaves nothing behind, and nobody looks in their mailbox any more", async () => {
    await call(await runOf(people.ann!.id), "gmail_send", { to: "bo@x.co", subject: "Hello", body: "Are you in?" });
    expect(await rows()).toHaveLength(1);
    await handles.sql(`DELETE FROM member WHERE "userId" = $1`, [people.ann!.id]);
    asked = [];
    await look();
    expect(await rows()).toEqual([]);
    expect(asked.filter((a) => a.who === "ann@acme.co")).toEqual([]);
    expect(await handles.sql(`SELECT 1 FROM sticks_mail_looks WHERE user_id = $1`, [people.ann!.id])).toEqual([]);
  });
});
