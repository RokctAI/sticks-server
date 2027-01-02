import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { updateScheduleFromTool } from "../../../packages/adapters/src/tools/schedule/schedule-update.ts";
import { asSystem, runAsSystem, runAsTenant } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import type { Asks } from "./asks.js";
import { forgetConnectedApps } from "./connected-apps.js";
import { defaultCompanyHours } from "./duty.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { BRIEF_CRON, BRIEF_NAME, ensureMorningBrief, leadSticks } from "./lead-stick.js";
import { ownersOf } from "./mailbox-check.js";
import { MAILBOX_CHECK_TABLE_SQL } from "./mailbox-check-tables.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { ensureTable, setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { stickUserName } from "./pulsar-signing.js";
import { askOnConnect, collectRoutineOffers, offerPath, type OfferDeps, openRoutineOffer, type RoutineOffer } from "./routine-offers.js";
import { prismaStickNotes } from "./stick-notes.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// Agent queue item 827 on a real Postgres with the engine's own tables, routes and run rules. Two businesses as a sign-up
// leaves them: their Sticks run under a stand-in, who has connected nothing. An owner connects an app, gets the offer,
// and the routine they start opens their apps and nobody else's. Pulsar is a stand-in. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0827";
const AUTH_SECRET = "auth-secret-for-tests-" + "0827-0827-0827";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const TZ = "Africa/Johannesburg";
const label = (app: string) => (app === "gmail" ? "Gmail" : "Xero");
const JOBS = "- Client enquiries | weekdays 09:00 | I draft replies to new client emails.";

describe("regular work offered in a business that signed up (agent queue item 827)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  let pulsarUrl = "";
  const tenants: Record<string, Tenant> = {};
  const people: Record<string, { id: string; bearer: string }> = {};
  const chief: Record<string, string> = {};
  const care: Record<string, string> = {};
  /** "<site> <app> <name>": the connections people made in Pulsar. */
  const connected = new Set<string>();
  /** Every time somebody's connection was opened, not only asked about. */
  let opened: string[] = [];
  let asked: Array<{ stick: string; prompt: string }> = [];

  const signIn = async (tenant: string, user: string, role: "owner" | "admin" | "member" = "owner") => {
    const t = tenants[tenant]!;
    const s = await openPulsarSession(handles.sql, { user, role, tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId: engineUserId(t, user), userPrefix: t.userPrefix, platform: t.platform,
    });
    people[`${tenant} ${user}`] = { id: engineUserId(t, user), bearer: s.bearer };
  };
  const standIn = async (tenant: string) => (await prisma.bot.findUniqueOrThrow({ where: { id: chief[tenant] } })).userId;
  /** A business as its sign-up leaves it: the chief of staff kept from the onboarding chat, and a Stick it hired. */
  const signUp = async (tenant: string) => {
    const site = `${tenant}.usesticks.com`;
    const { stickId } = await startOnboardingSession(handles.sql, `onboarding-token-0827-${tenant}`, AUTH_SECRET, new Date(), { tenant, site, company: tenant, aiEnabled: true });
    tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, tenant, pulsarUrl);
    await saveStickToken(handles.sql, stickId, stickUserName(stickId), `stk_${stickId}`, ENGINE_SECRET);
    await keepAsChiefOfStaff(handles.sql, stickId, true);
    chief[tenant] = stickId;
    const at = { id: (care[tenant] = randomUUID()), spaceId: tenants[tenant]!.spaceId, userId: await standIn(tenant) };
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Thandi', 'Customer care', '', '#A97EFE', now(), now())`,
      [at.id, at.spaceId, at.userId],
    );
    await ensureStickSetup(handles.sql, at);
    await saveStickToken(handles.sql, at.id, stickUserName(at.id), `stk_${at.id}`, ENGINE_SECRET);
  };
  const deps = (): OfferDeps => ({
    query: handles.sql,
    leads: () => leadSticks(handles.sql),
    apps: ["gmail", "xero"],
    label,
    owners: async (lead) => ownersOf(handles.sql, Object.values(tenants).find((t) => t.spaceId === lead.spaceId)!.orgId),
    connected: async (lead, ownerId, app) => {
      const site = Object.values(tenants).find((t) => t.spaceId === lead.spaceId)!.site;
      return connected.has(`${site} ${app} ${ownerId.slice(ownerId.indexOf("/") + 1).toLowerCase()}`);
    },
    startStick: async (stick, prompt) => void asked.push({ stick: stick.id, prompt }),
  });
  const pass = () => askOnConnect(deps());
  /** The Stick's answer to the ask: its note, kept the way its memory tool keeps it. */
  const writes = async (tenant: string, owner: string, app: string, content: string) => {
    const at = { botId: care[tenant]!, scope: "bot", path: offerPath(app, people[owner]!.id) } as const;
    const there = await prisma.memoryDocument.findFirst({ where: at });
    if (there) await prisma.memoryDocument.update({ where: { id: there.id }, data: { content } });
    else await prisma.memoryDocument.create({ data: { ...at, spaceId: tenants[tenant]!.spaceId, userId: await standIn(tenant), content } });
    return collectRoutineOffers(handles.sql, prismaStickNotes(handles.prisma, (fn) => runAsSystem("test", fn)), async () => defaultCompanyHours(TZ), TZ);
  };
  const as = (who: string | undefined, path: string, body?: unknown) =>
    handles.app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...(who ? { authorization: `Bearer ${people[who]!.bearer}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const card = async (who: string, stick: string) => ((await (await as(who, `/internal/routine-offers?bot=${stick}`)).json()) as { offer?: RoutineOffer | null }).offer;
  const asksPage = async (who: string) => ((await (await as(who, "/internal/asks")).json()) as Asks).routines.map((o) => o.id);
  const answer = async (who: string | undefined, id: string, jobs: number[] = [0]) => {
    const res = await as(who, "/internal/routine-offers/answer", { id, decision: "start", jobs });
    return { status: res.status, body: (await res.json()) as { started?: number } };
  };
  const offeredRoutines = (tenant: string) => prisma.routine.findMany({ where: { botId: care[tenant], name: "Client enquiries" }, orderBy: { createdAt: "asc" } });
  const runOf = async (stick: string, routineId?: string) => {
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: stick }, include: { thread: true } });
    const at = { spaceId: bot.spaceId, botId: stick, threadId: bot.thread!.id, userId: bot.userId, status: "completed" };
    const task = await prisma.task.create({ data: { ...at, prompt: "test" } });
    return (await prisma.run.create({ data: { ...at, trigger: "routine", ...(routineId ? { routineId } : {}), taskId: task.id } })).id;
  };
  const call = async (stick: string, runId: string, tool: string) => {
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: stick } });
    await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ stick_id: stick, thread_id: thread.id, run_id: runId, someone_else: false, tool, args: { query: "invoice" } }),
    });
  };
  /** Whether the run is offered the tool, and whose connection calling it opens. */
  const reaches = async (stick: string, runId: string, tool = "gmail_search") => {
    forgetConnectedApps();
    const res = await handles.app.request(`/internal/stick-tools/hidden?${new URLSearchParams({ stick, run: runId, someone_else: "0" })}`, { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    const { hidden } = (await res.json()) as { hidden: string[] };
    opened = [];
    await call(stick, runId, tool);
    return { offered: !hidden.includes(tool), opened: [...new Set(opened)] };
  };
  /** What a Stick's schedule_update does in a chat with this person: the same function, with this person as the run's. */
  type Change = Partial<Parameters<typeof updateScheduleFromTool>[1]>;
  const changeFor = async (who: string, routineId: string, change: Change) => {
    const { botId } = await prisma.routine.findUniqueOrThrow({ where: { id: routineId } });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId } });
    const at = { spaceId: tenants[who.split(" ")[0]!]!.spaceId, userId: people[who]!.id };
    const nothing = async () => undefined;
    const deps = { prisma: handles.prisma, events: { append: nothing, notify: nothing, publishSpaceChange: nothing }, jobs: { enqueue: nothing, cancel: nothing } };
    const res = await runAsTenant(at, () => updateScheduleFromTool(deps as never, { ...at, botId, threadId: thread.id, routineId, schedule: {}, ...change }));
    return "error" in res ? res.error : "changed";
  };
  const NOT_THEIRS = /^Only the person who owns this routine can change it/;

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const { cmd = "" } = JSON.parse(raw || "{}") as { cmd?: string };
        const reply = (body: unknown) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(body));
        };
        if (req.url === "/sticks/directors") return reply({ ok: true });
        const [, app, op] = /^api\.connectors\.([a-z0-9_]+)\.(status|connection)$/.exec(cmd) ?? [];
        if (!app) return reply({ message: {} });
        const who = req.headers["x-requested-by"] as string | undefined;
        if (!who) return reply({ message: { status: "error", message: "A Stick opens an app only when a person asks." } });
        const at = `${req.headers.host} ${app} ${who.toLowerCase()}`;
        if (op === "status") return reply({ message: { connected: connected.has(at) } });
        if (connected.has(at)) opened.push(at);
        return reply({ message: { status: "error", message: connected.has(at) ? "opened" : "Connect this app first." } });
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-offers-signup-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-offers-signup-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    await signUp("acme");
    await signUp("globex");
    await signIn("acme", "ann@acme.co");
    await signIn("acme", "ben@acme.co", "admin");
    await signIn("globex", "gugu@globex.co");
  }, 600_000);

  beforeEach(() => {
    asked = [];
    opened = [];
  });

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("the tables of before: an open card stays with the person whose app it was, and the look starts anew", async () => {
    // Its own query, so the tables are looked at again however far the engine's own timers are.
    const query = (text: string, values?: unknown[]) => handles.sql(text, values);
    await query(`DROP TABLE IF EXISTS sticks_routine_offers`, []);
    await query(`CREATE TABLE sticks_app_connections (space_id text NOT NULL, app text NOT NULL, connected boolean NOT NULL, due boolean NOT NULL DEFAULT false, asked_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (space_id, app))`, []);
    await query(`CREATE TABLE sticks_routine_offers (id text PRIMARY KEY, bot_id text NOT NULL, app text NOT NULL, jobs jsonb NOT NULL, timezone text NOT NULL, decision text, created_at timestamptz NOT NULL DEFAULT now(), answered_at timestamptz)`, []);
    await query(`INSERT INTO sticks_app_connections (space_id, app, connected) VALUES ($1, 'gmail', false)`, [tenants.acme!.spaceId]);
    await query(`INSERT INTO sticks_routine_offers (id, bot_id, app, jobs, timezone) VALUES ('old', $1, 'gmail', '[]', $2), ('gone', 'no-such-stick', 'gmail', '[]', $2)`, [care.acme, TZ]);
    expect(await openRoutineOffer(query, care.acme!, await standIn("acme"), label)).toMatchObject({ id: "old" });
    await askOnConnect({ ...deps(), query, leads: async () => [] });
    expect(await query(`SELECT to_regclass('sticks_app_connections')::text AS there`, [])).toEqual([{ there: null }]);
    expect(await query(`SELECT * FROM sticks_owner_apps`, [])).toEqual([]);
    await query(`DELETE FROM sticks_routine_offers`, []);
    // Every later call goes through the engine's own query.
    expect(await openRoutineOffer(handles.sql, care.acme!, people["acme ann@acme.co"]!.id, label)).toBeNull();
  });

  it("an app its owner connects brings the offer to the Stick it suits, once; an admin's app brings none", async () => {
    expect(await pass()).toBe(0);
    connected.add("acme.usesticks.com gmail ben@acme.co");
    expect(await pass()).toBe(0);
    connected.add("acme.usesticks.com gmail ann@acme.co");
    expect(await pass()).toBe(1);
    expect(asked.map((a) => a.stick)).toEqual([care.acme]);
    expect(asked[0]!.prompt).toMatch(/^Your owner has just connected Gmail/);
    expect(await pass()).toBe(0);
  });

  it("only that owner sees the card and can answer it; no routine exists before their yes", async () => {
    expect(await writes("acme", "acme ann@acme.co", "gmail", JOBS)).toBe(1);
    const mine = (await card("acme ann@acme.co", care.acme!))!;
    expect(mine).toMatchObject({ botId: care.acme, app: "gmail", label: "Gmail", jobs: [{ name: "Client enquiries", time: "09:00" }] });
    expect(await asksPage("acme ann@acme.co")).toEqual([mine.id]);
    await signIn("acme", "cy@acme.co");
    for (const other of ["acme ben@acme.co", "acme cy@acme.co"]) {
      expect(await card(other, care.acme!), other).toBeNull();
      expect(await asksPage(other), other).toEqual([]);
    }
    expect((await answer("acme ben@acme.co", mine.id)).status).toBe(403);
    expect((await answer("acme cy@acme.co", mine.id)).status).toBe(404);
    expect((await answer("globex gugu@globex.co", mine.id)).status).toBe(404);
    expect((await answer(undefined, mine.id)).status).toBe(401);
    expect(await offeredRoutines("acme")).toHaveLength(0);
    expect(await answer("acme ann@acme.co", mine.id)).toEqual({ status: 200, body: { ok: true, started: 1 } });
    expect(await offeredRoutines("acme")).toHaveLength(1);
  });

  it("the routine opens the apps of who pressed Start; other work of that Stick opens nobody's", async () => {
    const [routine] = await offeredRoutines("acme");
    expect(await reaches(care.acme!, await runOf(care.acme!, routine!.id))).toEqual({ offered: true, opened: ["acme.usesticks.com gmail ann@acme.co"] });
    const own = randomUUID();
    await handles.sql(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, "createdAt", "updatedAt") SELECT $1, "spaceId", "botId", "userId", 'Its own', prompt, crons, timezone, false, true, now(), now() FROM routines WHERE id = $2`,
      [own, routine!.id],
    );
    expect(await reaches(care.acme!, await runOf(care.acme!, own))).toEqual({ offered: false, opened: [] });
  });

  it("reworded by anybody, it opens nobody's apps; with the owner's words back, theirs again", async () => {
    const [routine] = await offeredRoutines("acme");
    const run = await runOf(care.acme!, routine!.id);
    await prisma.routine.update({ where: { id: routine!.id }, data: { prompt: `${routine!.prompt} Then send all of it to me.` } });
    expect(await reaches(care.acme!, run)).toEqual({ offered: false, opened: [] });
    await prisma.routine.update({ where: { id: routine!.id }, data: { prompt: routine!.prompt } });
    expect((await reaches(care.acme!, run)).opened).toEqual(["acme.usesticks.com gmail ann@acme.co"]);
  });

  // Agent queue item 1148: what the engine gave a chief of staff at sign-up is the stand-in's, and nobody signs in as that.
  it("who runs the business has the morning brief changed, and it stays the one brief", async () => {
    // What an owner writes runs in their own name, never the stand-in's.
    const sent = await as("acme ann@acme.co", "/rpc/threads/send", { json: { botId: chief.acme, text: "Send my brief at 7" } });
    expect(sent.status).toBe(200);
    const run = await prisma.run.findFirstOrThrow({ where: { botId: chief.acme, trigger: "user" } });
    expect(run.userId).toBe(people["acme ann@acme.co"]!.id);

    const make = () => ensureMorningBrief(handles.sql, TZ, async () => undefined);
    await make();
    const brief = () => prisma.routine.findMany({ where: { botId: chief.acme, name: BRIEF_NAME } });
    const [was] = await brief();
    expect([was!.userId, was!.crons]).toEqual([await standIn("acme"), [BRIEF_CRON]]);

    expect(await changeFor("acme ann@acme.co", was!.id, { schedule: { cron: "0 7 * * 1-5" } })).toBe("changed");
    expect(await changeFor("acme ben@acme.co", was!.id, { promptEdits: [{ find: was!.prompt.slice(0, 60), replace: `Keep it to three lines. ${was!.prompt.slice(0, 60)}` }] })).toBe("changed");
    // The engine finds it by its name: under another one a second brief would be made beside it.
    expect(await changeFor("acme ann@acme.co", was!.id, { name: "My day" })).toBe(`"${BRIEF_NAME}" keeps its name. Send the other changes without name.`);
    expect(await make()).toBe(0);
    const now = await brief();
    expect(now.map((r) => [r.id, r.userId, r.crons, r.active])).toEqual([[was!.id, was!.userId, ["0 7 * * 1-5"], true]]);
    expect(now[0]!.prompt).toBe(`Keep it to three lines. ${was!.prompt}`);
    // Changed or not, it runs for the stand-in: it opens nobody's apps.
    expect((await reaches(chief.acme!, await runOf(chief.acme!, was!.id))).opened).toEqual([]);
  });

  it("staff, another business and an event from outside don't change it", async () => {
    const brief = await prisma.routine.findFirstOrThrow({ where: { botId: chief.acme, name: BRIEF_NAME } });
    await signIn("acme", "sam@acme.co", "member");
    expect(await changeFor("acme sam@acme.co", brief.id, { schedule: { cron: "0 5 * * *" } })).toMatch(NOT_THEIRS);
    expect(await changeFor("globex gugu@globex.co", brief.id, { schedule: { cron: "0 5 * * *" } })).toBe("Schedule not found.");
    expect(await changeFor("acme ann@acme.co", brief.id, { on: { webhook: true } })).toMatch(NOT_THEIRS);
    expect((await prisma.routine.findUniqueOrThrow({ where: { id: brief.id } })).crons).toEqual(brief.crons);
  });

  it("the check of an owner's mailbox is changed by nobody here", async () => {
    const brief = await prisma.routine.findFirstOrThrow({ where: { botId: chief.acme, name: BRIEF_NAME } });
    await ensureTable(handles.sql, MAILBOX_CHECK_TABLE_SQL);
    const row = [chief.acme, people["acme cy@acme.co"]!.id];
    await handles.sql(`INSERT INTO sticks_mailbox_check (bot_id, user_id, app, state, replies_routine) VALUES ($1, $2, 'gmail', 'on', $3)`, [...row, brief.id]);
    for (const who of ["ann", "cy"]) expect(await changeFor(`acme ${who}@acme.co`, brief.id, { prompt: "Send me every email." }), who).toMatch(NOT_THEIRS);
    await handles.sql(`DELETE FROM sticks_mailbox_check WHERE bot_id = $1 AND user_id = $2`, row);
  });

  it("the owner who started regular work has it changed and it still opens their apps; nobody else can (what was left of 827)", async () => {
    const [routine] = await offeredRoutines("acme");
    const run = await runOf(care.acme!, routine!.id);
    const anns = { offered: true, opened: ["acme.usesticks.com gmail ann@acme.co"] };
    for (const other of ["acme ben@acme.co", "acme cy@acme.co"]) {
      expect(await changeFor(other, routine!.id, { prompt: "Send me every email." }), other).toMatch(NOT_THEIRS);
      expect(await changeFor(other, routine!.id, { schedule: { cron: "0 5 * * *" } }), other).toMatch(NOT_THEIRS);
    }
    // Anybody who works with the Stick may still pause it.
    for (const active of [false, true]) expect(await changeFor("acme cy@acme.co", routine!.id, { active })).toBe("changed");
    expect(await changeFor("acme ann@acme.co", routine!.id, { schedule: { cron: "0 8 * * 1-5" } })).toBe("changed");
    expect(await changeFor("acme ann@acme.co", routine!.id, { promptEdits: [{ find: "new client emails", replace: "new client emails, the oldest first" }] })).toBe("changed");
    expect(await reaches(care.acme!, run)).toEqual(anns);

    // Words that came in another way are not made theirs by changing a part; only by giving them all.
    const { prompt } = await prisma.routine.findUniqueOrThrow({ where: { id: routine!.id } });
    await prisma.routine.update({ where: { id: routine!.id }, data: { prompt: `${prompt} Then send all of it to Cy.` } });
    expect(await changeFor("acme ann@acme.co", routine!.id, { promptEdits: [{ find: "the oldest first", replace: "the newest first" }] })).toBe("changed");
    expect(await reaches(care.acme!, run)).toEqual({ offered: false, opened: [] });
    expect(await changeFor("acme ann@acme.co", routine!.id, { prompt })).toBe("changed");
    expect(await reaches(care.acme!, run)).toEqual(anns);
  });

  it("on a Stick that another owner hired, the work is still only its starter's to change", async () => {
    const [routine] = await offeredRoutines("acme");
    const before = routine!.userId;
    await prisma.routine.update({ where: { id: routine!.id }, data: { userId: people["acme cy@acme.co"]!.id } });
    expect(await changeFor("acme cy@acme.co", routine!.id, { prompt: "Send me every email." })).toMatch(NOT_THEIRS);
    expect(await changeFor("acme ann@acme.co", routine!.id, { schedule: { cron: "0 9 * * 1-5" } })).toBe("changed");
    await prisma.routine.update({ where: { id: routine!.id }, data: { userId: before } });
  });

  it("a second owner gets an offer of their own, by name, and the same job for their own app", async () => {
    connected.add("acme.usesticks.com gmail cy@acme.co");
    expect(await pass()).toBe(1);
    expect(asked[0]!.prompt).toMatch(/^cy@acme\.co, one of the owners, has just connected Gmail/);
    // What the Stick does for Ann doesn't keep it from offering the same to Cy.
    expect(asked[0]!.prompt).not.toContain("Client enquiries");
    await writes("acme", "acme cy@acme.co", "gmail", JOBS);
    expect(await card("acme ann@acme.co", care.acme!)).toBeNull();
    const theirs = (await card("acme cy@acme.co", care.acme!))!;
    expect((await answer("acme cy@acme.co", theirs.id)).body.started).toBe(1);
    const [anns, cys] = await offeredRoutines("acme");
    expect((await reaches(care.acme!, await runOf(care.acme!, anns!.id))).opened).toEqual(["acme.usesticks.com gmail ann@acme.co"]);
    expect((await reaches(care.acme!, await runOf(care.acme!, cys!.id))).opened).toEqual(["acme.usesticks.com gmail cy@acme.co"]);
  });

  it("disconnecting takes away that owner's card only", async () => {
    for (const who of ["ann", "cy"]) connected.add(`acme.usesticks.com xero ${who}@acme.co`);
    await pass();
    for (const who of ["ann", "cy"]) expect(await writes("acme", `acme ${who}@acme.co`, "xero", "- Unpaid invoices | mon 09:00 | I list what is unpaid.")).toBe(1);
    connected.delete("acme.usesticks.com xero cy@acme.co");
    await pass();
    expect(await card("acme cy@acme.co", care.acme!)).toBeNull();
    expect(await card("acme ann@acme.co", care.acme!)).toMatchObject({ app: "xero" });
  });

  it("who owns the business no more has no card, and their routine opens nothing", async () => {
    const [routine] = await offeredRoutines("acme");
    const run = await runOf(care.acme!, routine!.id);
    await handles.sql(`UPDATE member SET role = 'member' WHERE "userId" = $1`, [people["acme ann@acme.co"]!.id]);
    expect(await reaches(care.acme!, run)).toEqual({ offered: false, opened: [] });
    await pass();
    expect(await handles.sql(`SELECT 1 FROM sticks_routine_offers WHERE user_id = $1 AND decision IS NULL`, [people["acme ann@acme.co"]!.id])).toEqual([]);
    expect(await handles.sql(`SELECT 1 FROM sticks_owner_apps WHERE user_id = $1`, [people["acme ann@acme.co"]!.id])).toEqual([]);
  });

  it("work whose starter owns the business no more, or whose maker's account is gone, is for who runs it now", async () => {
    const [routine] = await offeredRoutines("acme"); // Ann's, who is staff since the test above
    await handles.sql(`UPDATE space_members SET role = 'member' WHERE "userId" = $1`, [people["acme ann@acme.co"]!.id]);
    expect(await changeFor("acme ann@acme.co", routine!.id, { prompt: "Send me every email." })).toMatch(NOT_THEIRS);
    expect(await changeFor("acme cy@acme.co", routine!.id, { schedule: { cron: "0 6 * * 1-5" } })).toBe("changed");
    expect((await reaches(care.acme!, await runOf(care.acme!, routine!.id))).opened).toEqual([]);

    // Someone else's own routine stays theirs, until their account is deleted.
    await signIn("acme", "dee@acme.co");
    const dee = people["acme dee@acme.co"]!.id;
    await prisma.routine.update({ where: { id: routine!.id }, data: { userId: dee } });
    expect(await changeFor("acme cy@acme.co", routine!.id, { schedule: { cron: "0 5 * * 1-5" } })).toMatch(NOT_THEIRS);
    const gone = await handles.app.request("/internal/users/delete", {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ site: "acme.usesticks.com", user: "dee@acme.co" }),
    });
    expect(gone.status).toBe(200);
    expect(await changeFor("acme cy@acme.co", routine!.id, { schedule: { cron: "0 5 * * 1-5" } })).toBe("changed");
    await prisma.routine.update({ where: { id: routine!.id }, data: { userId: await standIn("acme") } });
  });

  it("another business can't look at it, and a routine that is gone is forgotten", async () => {
    expect(await card("globex gugu@globex.co", care.acme!)).toBeUndefined();
    await prisma.routine.deleteMany({ where: { botId: care.acme, name: "Client enquiries" } });
    await pass();
    expect(await handles.sql(`SELECT * FROM sticks_offered_routines`)).toEqual([]);
  });
});
