import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { BOOKS_ELSEWHERE_NOTE, BOOKS_HERE_NOTE, NOBODY_THERE, NOT_THEIRS } from "./connect-card.js";
import { forgetConnectedApps, forgetPausedProviders } from "./connected-apps.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { saveSitePlan } from "./features.js";
import { BRIEF_NAME } from "./lead-stick.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { stickUserName } from "./pulsar-signing.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// A Stick notices that no mailbox is connected before it drafts (Ray 2026-12-24), on a real Postgres with the engine's
// own tables, routes and answer path, and a real chat: the owner writes, the Stick calls connect_app, the card shows, the
// owner connects, and the Stick carries on. The model is upstream's scripted one. Pulsar is a stand-in that knows people
// by the name they sign in with. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0105";
const AUTH_SECRET = "auth-secret-for-tests-" + "0105-0105-0105";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
/** Upstream's script answers these words with connect_app("gmail"). */
const ASKS_FOR_GMAIL = "Can you check my Gmail inbox?";

describe("a Stick says that an app isn't connected, with a button that connects it", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  let front: Server;
  let pulsarUrl = "";
  const tenants: Record<string, Tenant> = {};
  const people: Record<string, { id: string; bearer: string }> = {};
  const chief: Record<string, string> = {};
  /** "<site> <app> <name>": the connections people made in Pulsar. */
  const connected = new Set<string>();
  /** The sites whose company picked another home for its books. */
  const pausedAt = new Set<string>();

  const listen = async (server: Server) => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return (server.address() as AddressInfo).port;
  };
  const signIn = async (tenant: string, user: string, role: "owner" | "member" = "owner") => {
    const t = tenants[tenant]!;
    const id = engineUserId(t, user);
    const s = await openPulsarSession(handles.sql, { user, role, tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId: id, userPrefix: t.userPrefix, platform: t.platform,
    });
    people[user] = { id, bearer: s.bearer };
  };
  const signUp = async (tenant: string) => {
    const site = `${tenant}.usesticks.com`;
    const { stickId } = await startOnboardingSession(handles.sql, `onboarding-token-0105-${tenant}`, AUTH_SECRET, new Date(), { tenant, site, company: tenant, aiEnabled: true });
    tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, tenant, pulsarUrl);
    await saveStickToken(handles.sql, stickId, stickUserName(stickId), `stk_${stickId}`, ENGINE_SECRET);
    await keepAsChiefOfStaff(handles.sql, stickId, true);
    chief[tenant] = stickId;
  };
  const makeRun = async (stick: string, userId: string, more: { trigger?: string; routineId?: string } = {}) => {
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: stick }, include: { thread: true } });
    const at = { spaceId: bot.spaceId, botId: stick, threadId: bot.thread!.id, userId, status: "completed" };
    const task = await prisma.task.create({ data: { ...at, prompt: "test" } });
    return prisma.run.create({ data: { ...at, trigger: "user", ...more, taskId: task.id } });
  };
  const post = (path: string, body: unknown, authorization?: string) =>
    handles.app.request(path, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(authorization ? { authorization } : {}) }, body: JSON.stringify(body) });
  /** connect_app, as the run's tool sends it (patch 0105). */
  const connectApp = async (tenant: string, who: string, app: string) => {
    const run = await makeRun(chief[tenant]!, people[who]!.id);
    const res = await post("/internal/connect-card", { stick_id: chief[tenant], thread_id: run.threadId, run_id: run.id, someone_else: false, app }, `Bearer ${ENGINE_SECRET}`);
    return ((await res.json()) as { result: Record<string, unknown> }).result;
  };
  type Row = { id: string; user_id: string; need: string; run_id: string; message_id: string; answer: string | null };
  const cards = async (who: string) => ((await handles.sql(`SELECT * FROM sticks_connect_card WHERE user_id = $1 ORDER BY created_at`, [people[who]!.id])) as Row[]);
  const answer = async (tenant: string, by: string, row: Row, action: string) => {
    const input = { spaceId: tenants[tenant]!.spaceId, runId: row.run_id, messageId: row.message_id, answeredByUserId: people[by]!.id, answer: action };
    for (const hook of askAnswerHooks) if (await hook(input as never)) return true;
    return false;
  };
  const chat = async (tenant: string) =>
    (await prisma.message.findMany({ where: { thread: { botId: chief[tenant]! } }, orderBy: { seq: "asc" } })).map((m) => JSON.stringify(m.blocks));
  /** What the engine started the Stick with again, for this person. */
  const startedAgain = async (tenant: string, who: string) =>
    (await prisma.run.findMany({ where: { botId: chief[tenant]!, userId: people[who]!.id, trigger: "follow_up" }, include: { task: true }, orderBy: { createdAt: "asc" } })).map((r) => r.task.prompt);
  const look = async (who: string | undefined) => {
    const res = await post("/internal/connect-card/look", {}, who ? `Bearer ${people[who]!.bearer}` : undefined);
    return { status: res.status, body: (await res.json()) as { carried_on?: number } };
  };
  const noteFor = async (tenant: string, who: string, more: { trigger?: string; routineId?: string } = {}) => {
    const run = await makeRun(chief[tenant]!, people[who]!.id, more);
    const at = { runId: run.id, botId: run.botId, threadId: run.threadId, spaceId: run.spaceId, userId: run.userId, trigger: run.trigger, prompt: "Email the quote", model: { provider: "scripted", id: "scripted" } };
    return (await Promise.all(sticksRunNotes.map((note) => note(at)))).filter(Boolean).join("\n");
  };
  const hidden = async (tenant: string, who: string) => {
    const run = await makeRun(chief[tenant]!, people[who]!.id);
    const res = await handles.app.request(`/internal/stick-tools/hidden?${new URLSearchParams({ stick: chief[tenant]!, run: run.id, someone_else: "0" })}`, { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    return ((await res.json()) as { hidden: string[] }).hidden;
  };

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const { cmd = "" } = JSON.parse(raw || "{}") as { cmd?: string };
        const reply = (answer: unknown) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(answer));
        };
        if (req.url === "/sticks/directors") return reply({ ok: true });
        const app = /^api\.connectors\.([a-z0-9_]+)\.status$/.exec(cmd)?.[1];
        const who = req.headers["x-requested-by"] as string | undefined;
        if (cmd === "api.connectors.homes.paused") return reply({ message: { paused: pausedAt.has(String(req.headers.host)) ? ["pulsar-accounts"] : [] } });
        if (!app) return reply({ message: {} });
        if (!who) return reply({ message: { status: "error", message: "A Stick reads or sends mail only when a person asks." } });
        return reply({ message: { connected: connected.has(`${req.headers.host} ${app} ${who.toLowerCase()}`) } });
      });
    });
    pulsarUrl = `http://127.0.0.1:${await listen(pulsar)}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-connect-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    // The Sticks GitHub App, made up: this server can connect GitHub.
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    for (const [name, value] of [["id", "1"], ["private_key", key], ["slug", "sticks-test"], ["client_id", "c"], ["client_secret", "s"]]) await writeFile(join(secrets, `github_app_${name}`), value!);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-connect-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    // A run's tools reach the engine over loopback, as on the server.
    front = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        void (async () => {
          const headers = Object.fromEntries(Object.entries(req.headers).filter((h): h is [string, string] => typeof h[1] === "string"));
          const answer = await handles.app.request(req.url!, { method: req.method!, headers, ...(parts.length ? { body: Buffer.concat(parts).toString() } : {}) });
          res.statusCode = answer.status;
          res.setHeader("content-type", answer.headers.get("content-type") ?? "application/json");
          res.end(await answer.text());
        })();
      });
    });
    vi.stubEnv("API_PORT", String(await listen(front)));
    vi.stubEnv("STICKS_SECRETS_DIR", secrets);
    await signUp("acme");
    await signUp("globex");
    // The list that the hub had sent for a business on Ultra, when Connect app failed there (Cortex, 2026-12-31). It names no
    // app, because an app that a person connects comes with every plan: everything below works with it.
    await saveSitePlan(handles.sql, "acme.usesticks.com", { allowed_plugins: ["email", "pulsar-accounts", "pulsar-crm", "pulsar-documents", "pulsar-selling", "pulsar-stock", "tenders"] });
    await signIn("acme", "ann@acme.co");
    await signIn("acme", "cy@acme.co");
    await signIn("acme", "mo@acme.co", "member");
    await signIn("globex", "gugu@globex.co");
  }, 600_000);

  beforeEach(() => forgetConnectedApps());

  afterAll(async () => {
    vi.unstubAllEnvs();
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await new Promise((done) => front.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    askAnswerHooks.length = 0;
    sticksRunNotes.length = 0;
  });

  it("starts each run knowing what its person has not connected, and offers no tool for it", async () => {
    const note = await noteFor("acme", "ann@acme.co");
    expect(note).toContain('"mailbox"');
    expect(note).toContain("before you write, draft");
    const off = await hidden("acme", "ann@acme.co");
    for (const tool of ["gmail_send", "email_send", "email_search"]) expect(off, tool).toContain(tool);
    // Gugu has another mailbox: nothing is missing there.
    connected.add("globex.usesticks.com email gugu@globex.co");
    expect(await noteFor("globex", "gugu@globex.co")).not.toContain('"mailbox"');
    expect(await hidden("globex", "gugu@globex.co")).not.toContain("email_send");
  });

  it("says that the books are here and asks for no accounting program, until the business keeps them elsewhere", async () => {
    const note = await noteFor("acme", "ann@acme.co");
    expect(note).toContain(`${BOOKS_HERE_NOTE}\n${BOOKS_ELSEWHERE_NOTE}`);
    expect(note).not.toContain('Sage ("sage")');
    connected.add("globex.usesticks.com sage gugu@globex.co");
    forgetConnectedApps();
    expect(await noteFor("globex", "gugu@globex.co")).not.toContain(BOOKS_HERE_NOTE);
    connected.delete("globex.usesticks.com sage gugu@globex.co");
    forgetConnectedApps();
    pausedAt.add("globex.usesticks.com");
    forgetPausedProviders();
    expect(await noteFor("globex", "gugu@globex.co")).not.toContain(BOOKS_HERE_NOTE);
    pausedAt.clear();
    forgetPausedProviders();
    expect(await noteFor("globex", "gugu@globex.co")).toContain(BOOKS_HERE_NOTE);
  });

  it("in a real chat: the card comes, the owner connects, and the Stick carries on by itself", async () => {
    const who = "ann@acme.co";
    const sent = await post("/rpc/threads/send", { json: { botId: chief.acme, text: ASKS_FOR_GMAIL } }, `Bearer ${people[who]!.bearer}`);
    expect(sent.status, await sent.clone().text()).toBeLessThan(400);
    await vi.waitFor(async () => expect(await cards(who)).toHaveLength(1), { timeout: 120_000, interval: 500 });
    const [card] = await cards(who);
    expect(card).toMatchObject({ need: "gmail", answer: null });
    expect((await chat("acme")).filter((b) => b.includes("Gmail isn't connected, so I can't use it for you yet"))).toHaveLength(1);
    // Nothing is connected yet: looking changes nothing.
    expect(await look(who)).toEqual({ status: 200, body: { carried_on: 0 } });
    expect(await startedAgain("acme", who)).toEqual([]);
    connected.add("acme.usesticks.com gmail ann@acme.co");
    expect(await look(who)).toEqual({ status: 200, body: { carried_on: 1 } });
    const again = await startedAgain("acme", who);
    expect(again).toHaveLength(1);
    expect(again[0]).toMatch(/^Gmail is connected now.*Carry on by yourself/);
    expect((await cards(who))[0]).toMatchObject({ answer: "connected" });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: card!.run_id } })).status).toBe("completed");
    // Once only, and from then on its tools are there.
    expect((await look(who)).body).toEqual({ carried_on: 0 });
    expect(await startedAgain("acme", who)).toHaveLength(1);
    expect(await hidden("acme", who)).not.toContain("gmail_send");
    expect(await noteFor("acme", who)).not.toContain('"mailbox"');
    connected.delete("acme.usesticks.com gmail ann@acme.co");
  }, 180_000);

  it("shows one card, not two, and none for what is connected or can't be connected", async () => {
    expect(await connectApp("acme", "cy@acme.co", "email")).toMatchObject({ card_shown: true });
    expect(await connectApp("acme", "cy@acme.co", "mailbox")).toMatchObject({ card_shown: true });
    expect(await cards("cy@acme.co")).toHaveLength(1);
    expect(await connectApp("globex", "gugu@globex.co", "mailbox")).toMatchObject({ connected: true });
    for (const app of ["Pagesnap", "xero"]) expect(await connectApp("globex", "gugu@globex.co", app), app).toHaveProperty("error");
    expect(await cards("gugu@globex.co")).toEqual([]);
  });

  it("only the person it is for can answer, and an answer without a sign-in connects nothing", async () => {
    const [card] = await cards("cy@acme.co");
    expect(await answer("acme", "ann@acme.co", card!, "go_on")).toBe(true);
    expect((await cards("cy@acme.co"))[0]!.answer).toBeNull();
    expect((await chat("acme")).filter((b) => b.includes("Only the person I'm working for here"))).toHaveLength(1);
    // The website, or an app from before this card.
    expect(await answer("acme", "cy@acme.co", card!, "connect_gmail")).toBe(true);
    expect((await cards("cy@acme.co"))[0]!.answer).toBeNull();
    expect((await chat("acme")).filter((b) => b.includes("Gmail isn't connected yet. In the Sticks app"))).toHaveLength(1);
    expect(await startedAgain("acme", "cy@acme.co")).toEqual([]);
  });

  it("going on without it starts the Stick once, and the card is not shown again that day unless asked", async () => {
    const [card] = await cards("cy@acme.co");
    expect(await answer("acme", "cy@acme.co", card!, "go_on")).toBe(true);
    expect(await answer("acme", "cy@acme.co", card!, "go_on")).toBe(true);
    const again = await startedAgain("acme", "cy@acme.co");
    expect(again).toHaveLength(1);
    expect(again[0]).toContain("write the whole email here in the chat");
    expect(await noteFor("acme", "cy@acme.co")).toContain("go on without a mailbox");
    expect(await noteFor("acme", "ann@acme.co")).not.toContain("go on without");
  });

  it("a stranger, and somebody signed out, reach nothing", async () => {
    expect((await look(undefined)).status).toBe(401);
    expect((await post("/internal/connect-card", { stick_id: chief.acme, thread_id: "x", run_id: "x", app: "gmail" })).status).toBe(401);
    // Another business's Stick, with a chat that isn't its own.
    const run = await makeRun(chief.acme!, people["ann@acme.co"]!.id);
    const res = await post("/internal/connect-card", { stick_id: chief.globex, thread_id: run.threadId, run_id: run.id, someone_else: false, app: "gmail" }, `Bearer ${ENGINE_SECRET}`);
    expect((await res.json()) as unknown).toHaveProperty("result.error");
    // Gugu's look closes no card of Ann's.
    await connectApp("acme", "ann@acme.co", "gmail");
    connected.add("acme.usesticks.com gmail ann@acme.co");
    expect((await look("gugu@globex.co")).body).toEqual({ carried_on: 0 });
    expect((await cards("ann@acme.co")).at(-1)!.answer).toBeNull();
    connected.delete("acme.usesticks.com gmail ann@acme.co");
  });

  /** A brief the engine gave this business's chief of staff, for this person. */
  const briefOf = async (tenant: string, who: string): Promise<string> => {
    const [had] = (await handles.sql(`SELECT id FROM routines WHERE "botId" = $1 AND name = $2 LIMIT 1`, [chief[tenant], BRIEF_NAME])) as Array<{ id: string }>;
    if (had) return had.id;
    const id = randomUUID();
    await prisma.routine.create({ data: { id, spaceId: tenants[tenant]!.spaceId, botId: chief[tenant]!, userId: people[who]!.id, name: BRIEF_NAME, prompt: "brief", crons: ["30 7 * * *"], timezone: "Africa/Johannesburg", active: false } as never });
    return id;
  };
  const tryIn = async (tenant: string, run: { id: string; threadId: string }, app: string) => {
    const res = await post("/internal/connect-card", { stick_id: chief[tenant], thread_id: run.threadId, run_id: run.id, someone_else: false, app }, `Bearer ${ENGINE_SECRET}`);
    return ((await res.json()) as { result: Record<string, unknown> }).result;
  };
  const cardCount = async () => ((await handles.sql(`SELECT count(*)::int AS n FROM sticks_connect_card`, [])) as Array<{ n: number }>)[0]!.n;

  it("a morning brief shows no card by itself, and is told not to offer one", async () => {
    const routineId = await briefOf("acme", "ann@acme.co");
    const note = await noteFor("acme", "ann@acme.co", { trigger: "routine", routineId });
    expect(note).toContain("GitHub");
    expect(note).toContain("Do not offer to connect any of these in this message");
    expect(note).not.toContain("call connect_app with");
    const before = await cardCount();
    const run = await makeRun(chief.acme!, people["ann@acme.co"]!.id, { trigger: "routine", routineId });
    expect(await tryIn("acme", run, "github")).toEqual({ error: NOBODY_THERE });
    expect(await cardCount()).toBe(before);
  });

  // Ray 2026-12-28: "Cortex still offered me to connect to GitHub first I tap and it tried to connect and failed."
  it("once its person answered a question of that brief, the card comes, for GitHub too", async () => {
    const who = "ann@acme.co";
    const routineId = await briefOf("acme", who);
    const run = await makeRun(chief.acme!, people[who]!.id, { trigger: "routine", routineId });
    // Its number is taken first, as the engine does: a message that the engine posts meanwhile gets the next one.
    const thread = await prisma.thread.update({ where: { id: run.threadId }, data: { nextMessageSeq: { increment: 1 } } });
    const ask = { kind: "ask", text: "What first?", actions: [{ id: "github", label: "Connect GitHub" }, { id: "work", label: "Name a project" }] };
    const at = { threadId: run.threadId, botId: run.botId, runId: run.id, role: "bot" as const };
    const message = await prisma.message.create({ data: { ...at, seq: thread.nextMessageSeq - 1, blocks: [{ ...ask, status: "pending" }] } as never });
    const set = (more: object) => prisma.message.update({ where: { id: message.id }, data: { blocks: [{ ...ask, ...more }] } as never });
    // Not answered yet; answered by nobody in time; put away.
    for (const more of [{ status: "pending" }, { status: "answered", answer: "work", expired: true }, { status: "answered", answer: "", dismissed: true }]) {
      await set(more);
      expect(await tryIn("acme", run, "github"), JSON.stringify(more)).toEqual({ error: NOBODY_THERE });
    }
    await set({ status: "answered", answer: "github" });
    expect(await tryIn("acme", run, "github")).toMatchObject({ card_shown: true });
    const card = (await cards(who)).at(-1)!;
    expect(card).toMatchObject({ need: "github", answer: null });
    // Connected for this business, and only this one: the card closes and the Stick carries on.
    await handles.sql(`INSERT INTO sticks_github_installs (org_id, installation_id, account) VALUES ($1, 71, 'globex')`, [tenants.globex!.orgId]);
    expect((await look(who)).body).toEqual({ carried_on: 0 });
    await handles.sql(`INSERT INTO sticks_github_installs (org_id, installation_id, account) VALUES ($1, 72, 'acme')`, [tenants.acme!.orgId]);
    expect((await look(who)).body).toEqual({ carried_on: 1 });
    expect((await startedAgain("acme", who)).at(-1)).toMatch(/^GitHub is connected now/);
    await handles.sql(`DELETE FROM sticks_github_installs`, []);
  });

  it("somebody who doesn't run the business gets no GitHub card, whose button would refuse them", async () => {
    expect(await connectApp("acme", "mo@acme.co", "github")).toEqual({ error: NOT_THEIRS });
    expect(await noteFor("acme", "mo@acme.co")).not.toContain("GitHub");
    expect(await noteFor("acme", "ann@acme.co")).toContain('GitHub ("github")');
  });
});
