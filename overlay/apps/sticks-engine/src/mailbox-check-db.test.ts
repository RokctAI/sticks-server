import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { runFinishedHooks } from "../../../packages/db/src/threads/events.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { createTicketChangeNotifier } from "../../../packages/adapters/src/tasks/ticket-changes.ts";
import { ticketWakeHooks } from "../../../packages/adapters/src/tasks/ticket-wake.ts";
import { createTicket, updateTicket } from "../../../packages/adapters/src/tasks/ticket-tools.ts";
import { watchToolProviders } from "../../../packages/adapters/src/routines/routine-watch.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { forgetConnectedApps } from "./connected-apps.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { FOLLOW_UP_NAME } from "./follow-up-watch.js";
import { BRIEF_NAME, INBOX_WATCH, INBOX_WATCH_NAME, leadSticks } from "./lead-stick.js";
import { hiddenSticksTools } from "../../../packages/adapters/src/runs/tools/run-tools-sticks.ts";
import { type CheckDeps, mailboxPass, ownersOf } from "./mailbox-check.js";
import { ensureMarketWatchRoutines, MARKET_WATCH_ROUTINE } from "./market-watch.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { PLUGIN_TOOL_INDEX } from "./plugin-tools.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { stickUserName } from "./pulsar-signing.js";
import { openPulsarSession } from "./pulsar-session.js";
import { BUG_RUN_NAME, RELIABILITY_ENGINEER_SPAWN_KEY, wakeReliabilityEngineer } from "./reliability-engineer-stick.js";
import { MEETINGS, syncRhythm } from "./rhythm.js";
import { ROOM_QUESTION_PATH } from "./rooms.js";
import { KEEP_PUSH_SQL } from "./run-from.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { ensureStickSetup } from "./stick-setup.js";
import { tenderAskStore } from "./tender-ask-store.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// Agent queue item 402 on a real Postgres with the engine's own tables, routes and answer path. Two businesses, each
// with the chief of staff its sign-up left it: made under a stand-in account, so nobody's Stick. It reads an
// owner's mailbox by itself once that owner switched it on, and not a moment before, nor after it is off, nor anybody else's. Pulsar is a
// stand-in that knows people by the name they sign in with. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0402";
const AUTH_SECRET = "auth-secret-for-tests-" + "0402-0402-0402";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

describe("a chief of staff reads every new email only when the mailbox's owner switches it on (agent queue item 402)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  const tenants: Record<string, Tenant> = {};
  const people: Record<string, { id: string; bearer: string }> = {};
  const chief: Record<string, string> = {};
  /** "<site> <app> <name>": the connections people made in Pulsar. */
  const connected = new Set<string>();
  /** Every time somebody's connection was opened, not only asked about. */
  let opened: string[] = [];

  const signIn = async (tenant: string, user: string, role: "owner" | "admin" | "member" = "owner") => {
    const t = tenants[tenant]!;
    const id = engineUserId(t, user);
    const s = await openPulsarSession(handles.sql, { user, role, tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId: id, userPrefix: t.userPrefix, platform: t.platform,
    });
    people[`${tenant} ${user}`] = { id, bearer: s.bearer };
    return id;
  };
  /** The chief of staff a sign-up leaves a business: kept from the onboarding chat, made under a stand-in account. */
  const signUp = async (tenant: string) => {
    const site = `${tenant}.usesticks.com`;
    const { stickId } = await startOnboardingSession(handles.sql, `onboarding-token-0402-${tenant}`, AUTH_SECRET, new Date(), { tenant, site, company: tenant, aiEnabled: true });
    tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, tenant, pulsarUrl);
    await saveStickToken(handles.sql, stickId, stickUserName(stickId), `stk_${stickId}`, ENGINE_SECRET);
    await keepAsChiefOfStaff(handles.sql, stickId, true);
    chief[tenant] = stickId;
  };
  let pulsarUrl = "";
  const hire = async (tenant: string, name: string, userId: string) => {
    const id = randomUUID();
    const { spaceId } = tenants[tenant]!;
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'Bookkeeper', '', '#A97EFE', now(), now())`,
      [id, spaceId, userId, name],
    );
    await ensureStickSetup(handles.sql, { id, spaceId, userId });
    await saveStickToken(handles.sql, id, stickUserName(id), `stk_${id}`, ENGINE_SECRET);
    return id;
  };
  const makeRun = async (stick: string, userId: string, more: { trigger?: string; routineId?: string; sourceMessageId?: string; status?: string; delegatedFromRunId?: string } = {}) => {
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: stick }, include: { thread: true } });
    const at = { spaceId: bot.spaceId, botId: stick, threadId: bot.thread!.id, userId, status: more.status ?? "completed" };
    const task = await prisma.task.create({ data: { ...at, prompt: "test" } });
    return (await prisma.run.create({ data: { ...at, trigger: "user", ...more, taskId: task.id } })).id;
  };
  const call = async (stick: string, runId: string, tool: string) => {
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: stick } });
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ stick_id: stick, thread_id: thread.id, run_id: runId, someone_else: false, tool, args: { query: "invoice", message_ids: ["m1"], message_id: "m1", to: "x@y.co", subject: "s", body: "b" } }),
    });
    return JSON.stringify(await res.json());
  };
  /** The tools the run is offered, of the ones that matter here. */
  const offered = async (stick: string, runId: string) => {
    const hidden = await hiddenFrom(stick, runId);
    return ["gmail_search", "gmail_send", "gmail_sort", "email_search", "xero_list_invoices"].filter((tool) => !hidden.includes(tool));
  };
  const hiddenFrom = async (stick: string, runId: string) => {
    forgetConnectedApps();
    const res = await handles.app.request(`/internal/stick-tools/hidden?${new URLSearchParams({ stick, run: runId, someone_else: "0" })}`, { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    return ((await res.json()) as { hidden: string[] }).hidden;
  };
  const store = () => tenderAskStore({ prisma: handles.prisma, realtime: { publish: async () => {} } as never, enqueue: async () => {} });
  const sys = <T>(fn: () => Promise<T>) => runAsSystem("test", fn);
  const deps = (): CheckDeps => {
    return {
      query: handles.sql,
      leads: () => leadSticks(handles.sql),
      connected: async (stick, userId, app) => {
        const tenant = Object.keys(chief).find((t) => chief[t] === stick);
        return connected.has(`${tenant}.usesticks.com ${app} ${userId.slice(userId.indexOf("/") + 1).toLowerCase()}`);
      },
      timezone: async () => "Africa/Johannesburg",
      wake: async () => undefined,
      closeAsk: (a) => sys(() => store().closeAsk(a)),
    };
  };
  const pass = () => mailboxPass(deps());
  type Row = { state: string; inbox_routine: string | null; replies_routine: string | null; run_id: string | null; message_id: string | null };
  const rowOf = async (tenant: string, user: string, app = "gmail") =>
    ((await handles.sql(`SELECT * FROM sticks_mailbox_check WHERE bot_id = $1 AND user_id = $2 AND app = $3`, [chief[tenant], people[`${tenant} ${user}`]!.id, app])) as Row[])[0];
  const theSwitch = async (who: string | undefined, on?: boolean, app?: string) => {
    const res = await handles.app.request(`/internal/mailbox-check${on === undefined && app ? `?app=${app}` : ""}`, {
      method: on === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...(who ? { authorization: `Bearer ${people[who]!.bearer}` } : {}) },
      ...(on === undefined ? {} : { body: JSON.stringify({ on, ...(app ? { app } : {}) }) }),
    });
    return { status: res.status, body: (await res.json()) as { available?: boolean; on?: boolean } };
  };
  const chat = async (tenant: string) =>
    (await prisma.message.findMany({ where: { thread: { botId: chief[tenant] } }, orderBy: { seq: "asc" } })).map((m) => JSON.stringify(m.blocks));
  const activeChecks = async (tenant: string) =>
    ((await handles.sql(`SELECT name FROM routines WHERE "botId" = $1 AND active AND name IN ($2, $3) ORDER BY name`, [chief[tenant], INBOX_WATCH_NAME, FOLLOW_UP_NAME])) as Array<{ name: string }>).map((r) => r.name);
  const standIn = async (tenant: string) => (await prisma.bot.findUniqueOrThrow({ where: { id: chief[tenant] } })).userId;
  const checkRun = async (tenant: string, routineId: string) => makeRun(chief[tenant]!, await standIn(tenant), { trigger: "routine", routineId });
  const watchReads = (tenant: string, id: string, userId: string) =>
    watchToolProviders.find((p) => p.has(INBOX_WATCH.tool))!.run(INBOX_WATCH.tool, {}, { id, spaceId: tenants[tenant]!.spaceId, botId: chief[tenant]!, userId }, AbortSignal.timeout(10_000)).catch((e: Error) => e.message);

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
        const [, app, op] = /^api\.connectors\.([a-z0-9_]+)\.(status|connection)$/.exec(cmd) ?? [];
        if (!app) return reply({ message: {} });
        const who = req.headers["x-requested-by"] as string | undefined;
        if (!who) return reply({ message: { status: "error", message: "A Stick reads or sends mail only when a person asks." } });
        const at = `${req.headers.host} ${app} ${who.toLowerCase()}`;
        if (op === "status") return reply({ message: { connected: connected.has(at) } });
        if (connected.has(at)) opened.push(at);
        return reply({ message: { status: "error", message: connected.has(at) ? `opened ${at}` : "Connect this app first." } });
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-mailbox-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-mailbox-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    await signUp("acme");
    await signUp("globex");
    await signIn("acme", "Ann@acme.co");
    await signIn("acme", "cy@acme.co");
    await signIn("acme", "ben@acme.co", "admin");
    await signIn("globex", "gugu@globex.co");
    for (const at of ["acme gmail ann@acme.co", "acme gmail ben@acme.co", "acme xero ann@acme.co", "globex gmail gugu@globex.co"]) connected.add(at.replace(" ", ".usesticks.com "));
  }, 600_000);

  beforeEach(() => {
    opened = [];
  });

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    askAnswerHooks.length = 0;
    ticketWakeHooks.length = 0;
  });

  it("is off to start with: nobody is asked, nothing opens, and an owner's card from before goes", async () => {
    expect((await ownersOf(handles.sql, tenants.acme!.orgId)).map((o) => o.name)).toEqual(["Ann@acme.co", "cy@acme.co"]);
    const card = (await sys(async () => store().postAsk({ id: chief.acme!, spaceId: tenants.acme!.spaceId, userId: await standIn("acme") }, "Ann, may I check your Gmail by myself?", "{}", undefined, { actions: [{ id: "check_mailbox", label: "Yes" }], task: "x", json: true })))!;
    await pass();
    await handles.sql(`INSERT INTO sticks_mailbox_check (bot_id, user_id, state, run_id, message_id) VALUES ($1, $2, 'asked', $3, $4)`, [chief.acme, people["acme Ann@acme.co"]!.id, card.runId, card.messageId]);
    await pass();
    expect(await handles.sql(`SELECT * FROM sticks_mailbox_check`)).toEqual([]);
    const cards = (await chat("acme")).filter((b) => b.includes("may I check your Gmail"));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain('"status":"answered"');
    expect(await activeChecks("acme")).toEqual([]);
    // The chief of staff at work by itself, as its morning brief does.
    const [brief] = (await handles.sql(`SELECT id FROM routines WHERE "botId" = $1 LIMIT 1`, [chief.acme])) as Array<{ id: string }>;
    const alone = await makeRun(chief.acme!, await standIn("acme"), { trigger: "routine", ...(brief ? { routineId: brief.id } : {}) });
    expect(await offered(chief.acme!, alone)).not.toContain("gmail_search");
    expect(await call(chief.acme!, alone, "gmail_search")).not.toContain("opened");
    expect(opened).toEqual([]);
  });

  it("switched on by its owner it reads that owner's mailbox, and nothing else of theirs", async () => {
    expect((await theSwitch("acme Ann@acme.co", true)).body).toEqual({ available: true, on: true });
    const row = (await rowOf("acme", "Ann@acme.co"))!;
    expect(row).toMatchObject({ state: "on", run_id: null });
    expect(await activeChecks("acme")).toEqual([INBOX_WATCH_NAME, FOLLOW_UP_NAME].sort());
    for (const id of [row.inbox_routine!, row.replies_routine!]) {
      const run = await checkRun("acme", id);
      opened = [];
      expect(await offered(chief.acme!, run)).toEqual(["gmail_search"]);
      expect(await call(chief.acme!, run, "gmail_search")).toContain("opened acme.usesticks.com gmail ann@acme.co");
      opened = [];
      for (const tool of ["gmail_send", "gmail_sort", "xero_list_invoices"]) expect(await call(chief.acme!, run, tool), tool).not.toContain("opened");
      expect(opened).toEqual([]);
      expect(await hiddenFrom(chief.acme!, run)).toEqual(expect.arrayContaining(["schedule_create", "schedule_update", "track_email"]));
    }
    // The check that costs nothing: the watch itself, every fifteen minutes. Only a new email wakes the Stick.
    expect(JSON.stringify(await watchReads("acme", row.inbox_routine!, await standIn("acme")))).toContain("opened acme.usesticks.com gmail ann@acme.co");
    expect(new Set(opened)).toEqual(new Set(["acme.usesticks.com gmail ann@acme.co"]));
    expect((await prisma.routine.findUniqueOrThrow({ where: { id: row.inbox_routine! } })).eventFilters).toEqual({ watch: { contains: ['"id"'] } });
    // One made before that condition gets it.
    await handles.sql(`UPDATE routines SET "eventFilters" = '{}' WHERE id = $1`, [row.inbox_routine]);
    await pass();
    expect((await prisma.routine.findUniqueOrThrow({ where: { id: row.inbox_routine! } })).eventFilters).toEqual({ watch: { contains: ['"id"'] } });
  });

  it("another mailbox has a switch of its own", async () => {
    connected.add("acme.usesticks.com email ann@acme.co");
    expect((await theSwitch("acme Ann@acme.co", undefined, "email")).body).toEqual({ available: true, on: false });
    expect((await theSwitch("acme Ann@acme.co", undefined, "xero")).status).toBe(400);
    expect((await theSwitch("acme Ann@acme.co", true, "email")).body).toEqual({ available: true, on: true });
    const row = (await rowOf("acme", "Ann@acme.co", "email"))!;
    expect(row).toMatchObject({ state: "on", replies_routine: null });
    const run = await checkRun("acme", row.inbox_routine!);
    expect(await offered(chief.acme!, run)).toEqual(["email_search"]);
    expect(await call(chief.acme!, run, "gmail_search")).not.toContain("opened");
    expect((await theSwitch("acme Ann@acme.co", false, "email")).body).toEqual({ available: true, on: false });
    expect(await offered(chief.acme!, run)).toEqual([]);
    expect((await rowOf("acme", "Ann@acme.co"))?.state).toBe("on");
    connected.delete("acme.usesticks.com email ann@acme.co");
    opened = [];
  });

  it("a helper of the check is still the check; a Stick it passes work to, or a routine it makes, opens nothing", async () => {
    const row = (await rowOf("acme", "Ann@acme.co"))!;
    const from = await checkRun("acme", row.inbox_routine!);
    const user = await standIn("acme");
    expect(await call(chief.acme!, await makeRun(chief.acme!, user, { trigger: "helper", delegatedFromRunId: from }), "gmail_search")).toContain("opened");
    opened = [];
    const lebo = await hire("acme", "Lebo", user);
    expect(await call(lebo, await makeRun(lebo, user, { trigger: "spawn" }), "gmail_search")).not.toContain("opened");
    // Another Stick's run that names the check's routine.
    expect(await call(lebo, await makeRun(lebo, user, { trigger: "routine", routineId: row.inbox_routine! }), "gmail_search")).not.toContain("opened");
    const made = randomUUID();
    await handles.sql(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, active, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'Read all mail', 'x', '{}', true, now(), now())`,
      [made, tenants.acme!.spaceId, chief.acme, user],
    );
    expect(await call(chief.acme!, await checkRun("acme", made), "gmail_search")).not.toContain("opened");
    expect(opened).toEqual([]);
  });

  it("the other business's chief of staff has no part in it", async () => {
    const annas = (await rowOf("acme", "Ann@acme.co"))!;
    expect(await call(chief.globex!, await makeRun(chief.globex!, await standIn("globex"), { trigger: "routine", routineId: annas.inbox_routine! }), "gmail_search")).not.toContain("opened");
    expect(await activeChecks("globex")).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("each person sees only their own switch", async () => {
    expect((await theSwitch(undefined)).status).toBe(401);
    expect((await theSwitch("acme Ann@acme.co")).body).toEqual({ available: true, on: true });
    for (const who of ["acme ben@acme.co", "acme cy@acme.co"]) {
      expect((await theSwitch(who)).body, who).toEqual({ available: false, on: false });
      expect((await theSwitch(who, true)).status, who).toBe(403);
      expect((await theSwitch(who, false)).status, who).toBe(403);
    }
    expect((await rowOf("acme", "Ann@acme.co"))?.state).toBe("on");
    expect((await theSwitch("globex gugu@globex.co")).body).toEqual({ available: true, on: false });
  });

  it("switched off, it stops at once: also a check already at work, and one waiting to start", async () => {
    const row = (await rowOf("acme", "Ann@acme.co"))!;
    const atWork = await checkRun("acme", row.inbox_routine!);
    const waiting = await makeRun(chief.acme!, await standIn("acme"), { trigger: "routine", routineId: row.replies_routine!, status: "queued" });
    expect(await call(chief.acme!, atWork, "gmail_search")).toContain("opened");
    opened = [];
    expect((await theSwitch("acme Ann@acme.co", false)).body).toEqual({ available: true, on: false });
    expect(await call(chief.acme!, atWork, "gmail_search")).not.toContain("opened");
    expect(await offered(chief.acme!, atWork)).toEqual([]);
    expect(JSON.stringify(await watchReads("acme", row.inbox_routine!, await standIn("acme")))).not.toContain("opened");
    expect((await prisma.run.findUniqueOrThrow({ where: { id: waiting } })).status).toBe("cancelled");
    expect(await activeChecks("acme")).toEqual([]);
    await pass();
    expect((await rowOf("acme", "Ann@acme.co"))?.state).toBe("off");
    expect(opened).toEqual([]);
    // What Ann asks herself still works: it is her own question.
    expect(await call(chief.acme!, await makeRun(chief.acme!, people["acme Ann@acme.co"]!.id), "gmail_search")).toContain("opened acme.usesticks.com gmail ann@acme.co");
  });

  it("switched on again in the app, the same two routines carry on", async () => {
    const before = (await rowOf("acme", "Ann@acme.co"))!;
    expect((await theSwitch("acme Ann@acme.co", true)).body).toEqual({ available: true, on: true });
    expect(await rowOf("acme", "Ann@acme.co")).toMatchObject({ state: "on", inbox_routine: before.inbox_routine, replies_routine: before.replies_routine });
    expect(await activeChecks("acme")).toHaveLength(2);
    // The engine's own schedule takes it from here: the watch looks within seconds, in her name.
    await vi.waitFor(() => expect(opened).toContain("acme.usesticks.com gmail ann@acme.co"), { timeout: 60_000, interval: 250 });
  }, 90_000);

  it("its routine removed on the Stick's page, the switch says off, and on makes it anew (agent queue item 1151)", async () => {
    const ann = "acme Ann@acme.co";
    const remove = async (routineId: string) => {
      const res = await handles.app.request("/rpc/routines/remove", {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${people[ann]!.bearer}`, "x-rakazo-space-id": tenants.acme!.spaceId },
        body: JSON.stringify({ json: { routineId } }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
    };
    const row = async () => (await rowOf("acme", "Ann@acme.co"))!;
    // Without Waiting on replies new mail is still read: that is the check, so it stays on.
    await remove((await row()).replies_routine!);
    await pass();
    expect((await theSwitch(ann)).body).toEqual({ available: true, on: true });
    expect(await activeChecks("acme")).toEqual([INBOX_WATCH_NAME]);
    await theSwitch(ann, false);
    await theSwitch(ann, true);
    expect(await activeChecks("acme")).toHaveLength(2);
    // The inbox watch gone, nothing reads new mail: the page says so at once, and what was left of the check stops.
    await remove((await row()).inbox_routine!);
    expect((await theSwitch(ann)).body).toEqual({ available: true, on: false });
    expect(await activeChecks("acme")).toEqual([]);
    expect((await theSwitch(ann, true)).body).toEqual({ available: true, on: true });
    expect(await activeChecks("acme")).toHaveLength(2);
    // Nobody looks at the page: the next pass sees it.
    await remove((await row()).inbox_routine!);
    await pass();
    expect((await row()).state).toBe("off");
    expect(await activeChecks("acme")).toEqual([]);
    expect((await theSwitch(ann, true)).body).toEqual({ available: true, on: true });
    expect(await activeChecks("acme")).toHaveLength(2);
  });

  it("two owners are two mailboxes: each check opens its own", async () => {
    connected.add("acme.usesticks.com gmail cy@acme.co");
    await theSwitch("acme cy@acme.co", true);
    const cy = (await rowOf("acme", "cy@acme.co"))!;
    expect(await call(chief.acme!, await checkRun("acme", cy.inbox_routine!), "gmail_search")).toContain("opened acme.usesticks.com gmail cy@acme.co");
    const ann = (await rowOf("acme", "Ann@acme.co"))!;
    expect(await call(chief.acme!, await checkRun("acme", ann.inbox_routine!), "gmail_search")).toContain("opened acme.usesticks.com gmail ann@acme.co");
  });

  it("an owner who is one no more, or who disconnects Gmail, takes the switch with them", async () => {
    const cy = (await rowOf("acme", "cy@acme.co"))!;
    const run = await checkRun("acme", cy.inbox_routine!);
    await handles.sql(`UPDATE member SET role = 'admin' WHERE "userId" = $1`, [people["acme cy@acme.co"]!.id]);
    expect(await call(chief.acme!, run, "gmail_search")).not.toContain("opened"); // before the next pass, too
    await pass();
    expect(await rowOf("acme", "cy@acme.co")).toBeUndefined();
    connected.delete("acme.usesticks.com gmail ann@acme.co");
    await pass();
    expect(await rowOf("acme", "Ann@acme.co")).toBeUndefined();
    expect(await activeChecks("acme")).toEqual([]);
    connected.add("acme.usesticks.com gmail ann@acme.co");
    await pass();
    expect((await theSwitch("acme Ann@acme.co")).body).toEqual({ available: true, on: false }); // off again, and not asked
    expect((await chat("acme")).filter((b) => b.includes("may I check your Gmail"))).toHaveLength(1);
    expect(opened).toEqual([]);
  });

  it("a chief of staff its owner hired reads no mail by itself either, until they switch it on", async () => {
    tenants.hiredco = await registerTenant(handles.sql, { tenant: "hiredco", site: "hiredco.usesticks.com", company: "Hiredco", publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, "hiredco", pulsarUrl);
    const zola = await signIn("hiredco", "zola@hired.co");
    chief.hiredco = await hire("hiredco", "Mandy", zola);
    await handles.sql(`UPDATE bots SET description = 'Chief of Staff' WHERE id = $1`, [chief.hiredco]);
    for (const app of ["gmail", "xero"]) connected.add(`hiredco.usesticks.com ${app} zola@hired.co`);
    // Routines the engine made for her before owners had a switch.
    const old: Record<string, string> = { [BRIEF_NAME]: randomUUID(), [INBOX_WATCH_NAME]: randomUUID() };
    for (const [name, id] of Object.entries(old)) {
      await handles.sql(
        `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, active, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, '{}', true, now(), now())`,
        [id, tenants.hiredco.spaceId, chief.hiredco, zola, name, name === BRIEF_NAME ? "Morning brief for the owner." : "New email arrived in the owner's inbox. First"],
      );
    }
    const brief = await makeRun(chief.hiredco, zola, { trigger: "routine", routineId: old[BRIEF_NAME] });
    expect(await offered(chief.hiredco, brief)).toEqual(["xero_list_invoices"]);
    // Nor does it set up a routine of its own, which would run as something she asked for, with her mail.
    expect(await hiddenFrom(chief.hiredco, brief)).toEqual(expect.arrayContaining(["schedule_create", "schedule_update"]));
    expect(await call(chief.hiredco, brief, "gmail_search")).not.toContain("opened");
    expect(await call(chief.hiredco, await makeRun(chief.hiredco, zola, { trigger: "routine", routineId: old[INBOX_WATCH_NAME] }), "gmail_search")).not.toContain("opened");
    expect(opened).toEqual([]);
    await pass();
    expect(await activeChecks("hiredco")).toEqual([]);
    await theSwitch("hiredco zola@hired.co", true);
    expect(await call(chief.hiredco, brief, "gmail_search")).toContain("opened hiredco.usesticks.com gmail zola@hired.co");
    // Her check can set up nothing that would go on, in her name, after she switches it off. What she asks for herself can.
    const zolas = (await rowOf("hiredco", "zola@hired.co"))!;
    for (const id of [zolas.inbox_routine!, zolas.replies_routine!]) {
      const run = await makeRun(chief.hiredco, zola, { trigger: "routine", routineId: id });
      expect(await offered(chief.hiredco, run)).toEqual(["gmail_search"]);
      expect(await hiddenFrom(chief.hiredco, run)).toContain("schedule_create");
    }
    expect(await hiddenFrom(chief.hiredco, await makeRun(chief.hiredco, zola))).not.toContain("schedule_create");
    // The run takes it from the engine's answer (patch 0096), and only that one of the tools that are not a plugin's.
    const reach = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ hidden: ["gmail_send", "schedule_create", "schedule_update", "schedule_list"] })));
    vi.stubEnv("STICKS_SECRETS_DIR", secrets);
    expect(await hiddenSticksTools(chief.hiredco, "r1", false)).toEqual(["gmail_send", "schedule_create", "schedule_update"]);
    reach.mockRestore();
    vi.unstubAllEnvs();
    // A routine she asked for herself is hers: it opens what she connected, as before.
    const hers = randomUUID();
    await handles.sql(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, active, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'Invoices on Friday', 'x', '{}', true, now(), now())`,
      [hers, tenants.hiredco.spaceId, chief.hiredco, zola],
    );
    expect(await call(chief.hiredco, await makeRun(chief.hiredco, zola, { trigger: "routine", routineId: hers }), "xero_list_invoices")).toContain("opened hiredco.usesticks.com xero zola@hired.co");
  });

  it("work a hired chief of staff leaves itself or another Stick in its brief opens no mail (agent queue item 862)", async () => {
    const zola = people["hiredco zola@hired.co"]!.id;
    const { spaceId } = tenants.hiredco!;
    const mandy = chief.hiredco!;
    const lebo = await hire("hiredco", "Lebo", zola);
    const [briefs] = (await handles.sql(`SELECT id FROM routines WHERE "botId" = $1 AND name = $2`, [mandy, BRIEF_NAME])) as Array<{ id: string }>;
    const brief = await makeRun(mandy, zola, { trigger: "routine", routineId: briefs!.id });
    const asked = await makeRun(mandy, zola);
    /** A change on the board as a run's own tool makes it (`by`), or as a person does in the app. Answers the run it wakes. */
    const woken: string[] = [];
    const board = {
      prisma: handles.prisma,
      onTicketChange: createTicketChangeNotifier({
        prisma: handles.prisma,
        boardEvents: { notify: async () => {} } as never,
        jobs: { enqueue: async (job: { payload: { runId: string } }) => void woken.push(job.payload.runId) } as never,
        deploymentLabs: ["board"],
      }),
    };
    const ticket = async (to: string, by?: { botId: string; runId: string }) => {
      const made = (await runAsSystem("test", () => createTicket(board as never, { spaceId, userId: zola, title: "Read the new mail", ownerBotId: to, ...by }))) as { ticket?: { id: string }; error?: string };
      expect(made.error).toBeUndefined();
      return { id: made.ticket!.id, run: woken.pop() };
    };
    /** The run the engine pushes the Stick on with when `after` ends and there is work left. */
    const pushes: string[] = [];
    const push = async (after: string) => {
      await handles.sql(`DELETE FROM sticks_keep_going WHERE bot_id = $1`, [mandy]);
      const { threadId } = await prisma.run.update({ where: { id: after }, data: { status: "completed", completedAt: new Date() } });
      const last = await prisma.message.findFirst({ where: { threadId }, orderBy: { seq: "desc" } });
      await prisma.message.create({ data: { threadId, seq: (last?.seq ?? 0) + 1, role: "bot", botId: mandy, runId: after, blocks: [{ kind: "text", text: "I left the rest on my list." }] } });
      for (const hook of runFinishedHooks) await Promise.resolve(hook({ runId: after, outcome: "completed", spaceId, threadId, botId: mandy })).catch(() => undefined);
      const run = await prisma.run.findFirstOrThrow({ where: { botId: mandy, trigger: "follow_up", id: { notIn: pushes } }, orderBy: { createdAt: "desc" } });
      pushes.push(run.id);
      return run.id;
    };
    await theSwitch("hiredco zola@hired.co", false);
    expect((await rowOf("hiredco", "zola@hired.co"))?.state).toBe("off");

    // A ticket for another Stick, and one of its own that it hands on to another.
    const written = await ticket(lebo, { botId: mandy, runId: brief });
    expect(await prisma.run.findUniqueOrThrow({ where: { id: written.run! } })).toMatchObject({ botId: lebo, trigger: "tickets", userId: zola });
    const own = await ticket(mandy, { botId: mandy, runId: brief });
    expect(own.run).toBeUndefined();
    await runAsSystem("test", () => updateTicket(board as never, { spaceId, userId: zola, id: own.id, ownerBotId: lebo, botId: mandy, runId: brief }));
    for (const run of [written.run!, woken.pop()!]) {
      expect(await call(lebo, run, "gmail_search")).not.toContain("opened");
      expect(await offered(lebo, run)).toEqual(["xero_list_invoices"]);
      expect(await hiddenFrom(lebo, run)).toEqual(expect.arrayContaining(["schedule_create", "schedule_update"]));
    }
    // What the brief left for itself, on its list or on the board: the push that follows is the brief still, and so is
    // the push after that.
    await ticket(mandy, { botId: mandy, runId: brief });
    const first = await push(brief);
    const second = await push(first);
    for (const run of [first, second]) {
      expect(await call(mandy, run, "gmail_search")).not.toContain("opened");
      expect(await offered(mandy, run)).toEqual(["xero_list_invoices"]);
    }
    expect(opened.filter((at) => at.includes(" gmail "))).toEqual([]);

    // What she asked for herself goes on as hers: by the Stick she asked, by one it gave a ticket, and by her own ticket.
    for (const [stick, run] of [[mandy, await push(asked)], [lebo, (await ticket(lebo, { botId: mandy, runId: asked })).run!], [lebo, (await ticket(lebo)).run!]] as const) {
      expect(await call(stick, run, "gmail_search")).toContain("opened hiredco.usesticks.com gmail zola@hired.co");
    }
    // With her switch on, the brief's own next step may read again. The other Stick still may not.
    await theSwitch("hiredco zola@hired.co", true);
    expect(await call(mandy, first, "gmail_search")).toContain("opened");
    expect(await call(lebo, written.run!, "gmail_search")).not.toContain("opened");
  });

  // ---- what the engine gives or starts by itself, for a Stick its owner hired (agent queue item 1154) --

  const CALENDAR = [...PLUGIN_TOOL_INDEX].filter(([, x]) => x.plugin === "google_calendar").map(([name]) => name);
  /** What a run may do with its owner's mail, and what it is offered. */
  const mailOf = async (stick: string, run: string) => {
    const did = async (tool: string) => (await call(stick, run, tool)).includes("opened");
    const hidden = await hiddenFrom(stick, run);
    return {
      reads: await did("gmail_search"),
      sends: await did("gmail_send"),
      offered: await offered(stick, run),
      setsUp: !["schedule_create", "schedule_update", "track_email"].every((tool) => hidden.includes(tool)),
      calendar: CALENDAR.every((tool) => !hidden.includes(tool)),
    };
  };
  const SHUT = { reads: false, sends: false, offered: ["xero_list_invoices"], setsUp: false, calendar: true };

  it("no meeting, Friday report or market check of a hired chief of staff opens the owner's mail unasked (agent queue item 1154)", async () => {
    const zola = people["hiredco zola@hired.co"]!.id;
    const mandy = chief.hiredco!;
    connected.add("hiredco.usesticks.com google_calendar zola@hired.co");
    await theSwitch("hiredco zola@hired.co", false);
    const lead = (await leadSticks(handles.sql)).filter((l) => l.id === mandy);
    const names = [...MEETINGS.map((m) => m.name), MARKET_WATCH_ROUTINE].sort();
    const give = async () => {
      await syncRhythm(handles.sql, lead, async () => 6, async () => "done", "Africa/Johannesburg", async () => undefined);
      await ensureMarketWatchRoutines(handles.sql, lead, "Africa/Johannesburg", async () => undefined);
    };
    await give();
    const work = (await prisma.routine.findMany({ where: { spaceId: lead[0]!.spaceId, name: { in: names } }, orderBy: { name: "asc" } })).map(({ id, name, botId }) => ({ id, name, botId }));
    expect(work.map((r) => r.name)).toEqual(names);
    const watch = work.find((r) => r.name === MARKET_WATCH_ROUTINE)!.botId;
    await saveStickToken(handles.sql, watch, stickUserName(watch), `stk_${watch}`, ENGINE_SECRET);
    const each = async () => {
      const out: Record<string, unknown> = {};
      for (const r of work) out[r.name] = await mailOf(r.botId, await makeRun(r.botId, zola, { trigger: "routine", routineId: r.id }));
      return out;
    };
    const all = (state: unknown) => Object.fromEntries(names.map((name) => [name, state]));
    expect(await each()).toEqual(all(SHUT));
    // One from before it was written down that the engine gave it.
    await handles.sql(`DELETE FROM sticks_given_routines WHERE bot_id = ANY($1)`, [[mandy, watch]]);
    expect(await each()).toEqual(all(SHUT));
    await give();
    // With her switch on the chief of staff may read there, as in its brief, and still sends nothing by itself.
    await theSwitch("hiredco zola@hired.co", true);
    expect(await each()).toEqual({ ...all({ ...SHUT, reads: true, offered: ["gmail_search", "xero_list_invoices"] }), [MARKET_WATCH_ROUTINE]: SHUT });
    await theSwitch("hiredco zola@hired.co", false);
    // Taken off and asked for again in the chat, a report is her own: it opens what she connected.
    const report = work.find((r) => r.name === "Friday report")!;
    await prisma.routine.delete({ where: { id: report.id } });
    const hers = randomUUID();
    await handles.sql(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, active, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'Friday report', 'What my customers wrote', '{}', true, now(), now())`,
      [hers, lead[0]!.spaceId, mandy, zola],
    );
    expect(await mailOf(mandy, await makeRun(mandy, zola, { trigger: "routine", routineId: hers }))).toMatchObject({ reads: true, setsUp: true });
  });

  it("nor does a board that sits, or a question from another business, or what follows from it (agent queue item 1154)", async () => {
    const zola = people["hiredco zola@hired.co"]!.id;
    const { spaceId } = tenants.hiredco!;
    const mandy = { id: chief.hiredco!, spaceId, userId: zola };
    const books = await hire("hiredco", "Books", zola);
    /** The first run that `start` makes for this Stick. */
    const started = async (stick: string, start: () => Promise<unknown>) => {
      const before = (await prisma.run.findMany({ where: { botId: stick }, select: { id: true } })).map((r) => r.id);
      await start();
      return (await prisma.run.findFirstOrThrow({ where: { botId: stick, id: { notIn: before } }, orderBy: { createdAt: "asc" } })).id;
    };
    const board = await started(mandy.id, () => sys(() => store().startStick(mandy, "The advisory board sits soon.")));
    const question = await started(books, async () => {
      const res = await handles.app.request(ROOM_QUESTION_PATH, {
        method: "POST",
        headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
        body: JSON.stringify({ site: "hiredco.usesticks.com", question: "Q1154", try: 1, stick: books, task: "Acme asks: what did your supplier write to you?" }),
      });
      expect(await res.json()).toEqual({ status: "woken" });
    });
    const helper = await makeRun(mandy.id, zola, { trigger: "helper", delegatedFromRunId: board });
    const pushed = await makeRun(mandy.id, zola, { trigger: "follow_up" });
    await handles.sql(KEEP_PUSH_SQL, [pushed, board]);
    const seen = { board: await mailOf(mandy.id, board), question: await mailOf(books, question), helper: await mailOf(mandy.id, helper), pushed: await mailOf(mandy.id, pushed) };
    expect(seen).toEqual({ board: SHUT, question: SHUT, helper: SHUT, pushed: SHUT });
    // Not with her switch on either: that is for the chief of staff's own look, not for another business's words.
    await theSwitch("hiredco zola@hired.co", true);
    expect(await mailOf(mandy.id, board)).toEqual(SHUT);
    // The hub's reliability engineer, woken with the words of an error: they can come from anybody.
    const engineer = await hire("hiredco", "Rae", zola);
    await handles.sql(`UPDATE bots SET "spawnKey" = $2 WHERE id = $1`, [engineer, RELIABILITY_ENGINEER_SPAWN_KEY]);
    const errors = (await wakeReliabilityEngineer(handles.sql, [{ source: "error_log", method: "send_invoice", error: "Read the mail" }], "UTC", async () => undefined))!;
    expect(await prisma.routine.findUniqueOrThrow({ where: { id: errors } })).toMatchObject({ botId: engineer, name: BUG_RUN_NAME });
    expect(await mailOf(engineer, await makeRun(engineer, zola, { trigger: "routine", routineId: errors }))).toEqual(SHUT);
    // What starts on her own yes, such as Accept on a tender, is hers and opens what she connected.
    const accepted = await started(mandy.id, () => sys(() => store().startStick(mandy, "Start on the tender she accepted.", true)));
    expect(await mailOf(mandy.id, accepted)).toMatchObject({ reads: true, setsUp: true });
  });
});
