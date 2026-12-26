import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { forgetConnectedApps } from "./connected-apps.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { startOnboardingSession } from "./onboarding-sessions.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { requesterSignature, stickUserName } from "./pulsar-signing.js";
import { openPulsarSession } from "./pulsar-session.js";
import { sticksWithDirectors, syncStickDirectors } from "./stick-account-ensure.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// Agent queue item 393 on a real Postgres with the engine's own tables and routes: a business's Stick is offered, and
// opens, the apps of the person who asked it and nobody else's. Pulsar is a stand-in that keeps its rules (core
// pulsar/connector_access.py and stick_accounts.py): it knows people by the name they sign in with, takes only a
// signed requester who may direct the Stick, and keeps each business's connections apart. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0393";
const AUTH_SECRET = "auth-secret-for-tests-" + "0393-0393-0393";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const RAY = "ray@example.com";

describe("a Stick opens the apps of the person who asked, on a real database (agent queue item 393)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  const tenants: Record<string, Tenant> = {};
  /** "<site> <app> <name>": the connections people made in Pulsar. */
  const connected = new Set<string>();
  /** "<site> <stick>": who Pulsar lets direct that Stick. */
  const directors: Record<string, string[]> = {};
  /** "<site> <stick>": the name Pulsar was last told for that Stick. */
  const names: Record<string, string | undefined> = {};
  let calls: Array<{ site: string; cmd: string; who: string | undefined }> = [];

  const signIn = async (tenant: string, user: string, role: "owner" | "admin" | "member" = "owner") => {
    const t = tenants[tenant]!;
    const userId = engineUserId(t, user);
    await openPulsarSession(handles.sql, { user, role, tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId, userPrefix: t.userPrefix, platform: t.platform,
    });
    return userId;
  };
  const hire = async (tenant: string, name: string, userId: string) => {
    const id = randomUUID();
    const { spaceId, site } = tenants[tenant]!;
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'Works', '', '#A97EFE', now(), now())`,
      [id, spaceId, userId, name],
    );
    await ensureStickSetup(handles.sql, { id, spaceId, userId });
    await saveStickToken(handles.sql, id, stickUserName(id), `stk_${id}`, ENGINE_SECRET);
    directors[`${site} ${id}`] = [];
    return id;
  };
  const makeRun = async (stick: string, userId: string, trigger = "user", sourceMessageId?: string) => {
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: stick }, include: { thread: true } });
    const at = { spaceId: bot.spaceId, botId: stick, threadId: bot.thread!.id, userId, status: "completed" };
    const task = await prisma.task.create({ data: { ...at, prompt: "test" } });
    return (await prisma.run.create({ data: { ...at, taskId: task.id, trigger, sourceMessageId } })).id;
  };
  let seq = 0;
  /** The message a Stick's run sends another Stick, as upstream keeps it: one in each chat, the second naming the first. */
  const messageFrom = async (from: string, runId: string, to: string) => {
    const thread = async (stick: string) => (await prisma.thread.findFirstOrThrow({ where: { botId: stick } })).id;
    const out = await prisma.message.create({
      data: { threadId: await thread(from), seq: (seq += 1), role: "bot", botId: from, runId, blocks: [{ kind: "bot_message_sent", toBotId: to, toBotName: "To", text: "Check the inbox" }] },
    });
    const received = { kind: "bot_message_received", fromBotId: from, fromBotName: "From", text: "Check the inbox", returnToMessageId: out.id };
    return (await prisma.message.create({ data: { threadId: await thread(to), seq: (seq += 1), role: "user", blocks: [received] } })).id;
  };
  /** Which of the two apps the run is offered, by the route a run asks before its first turn. */
  const offered = async (stick: string, runId: string | undefined, someoneElse = false) => {
    const q = new URLSearchParams({ stick, ...(runId ? { run: runId } : {}), someone_else: someoneElse ? "1" : "0" });
    const res = await handles.app.request(`/internal/stick-tools/hidden?${q}`, { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    expect(res.status).toBe(200);
    const { hidden } = (await res.json()) as { hidden: string[] };
    return [["gmail", "gmail_search"], ["xero", "xero_list_invoices"]].filter(([, tool]) => !hidden.includes(tool!)).map(([app]) => app);
  };
  const callTool = async (stick: string, runId: string, tool: string, someoneElse = false, args: Record<string, unknown> = { query: "invoice" }) => {
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: stick } });
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ stick_id: stick, thread_id: thread.id, run_id: runId, someone_else: someoneElse, tool, args }),
    });
    return { status: res.status, body: JSON.stringify(await res.json()) };
  };
  const syncDirectors = () => syncStickDirectors(handles.sql, ENGINE_SECRET);

  let ann: string;
  let ben: string;
  let sam: string;
  let lebo: string;

  beforeAll(async () => {
    vi.stubEnv("HUB_ADMIN_EMAIL", RAY);
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { stick?: string; directors?: string[]; name?: string; cmd?: string };
        const reply = (status: number, answer: unknown) => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(answer));
        };
        if (req.url === "/sticks/directors") {
          const key = `${req.headers["x-sticks-site"]} ${body.stick}`;
          directors[key] = [...new Set([...(directors[key] ?? []), ...(body.directors ?? [])])];
          names[key] = body.name;
          return reply(200, { ok: true, directors: directors[key] });
        }
        const cmd = body.cmd ?? "";
        if (!cmd) return reply(404, { ok: false, reason: "not_found" });
        const site = String(req.headers.host);
        const who = req.headers["x-requested-by"] as string | undefined;
        const stick = String(req.headers.authorization).replace("token stk_", "");
        calls.push({ site, cmd, who });
        if (who) {
          const signature = String(req.headers["x-requested-by-signature"]);
          const at = Number(/^t=(\d+),/.exec(signature)?.[1]);
          if (requesterSignature(ENGINE_SECRET, stickUserName(stick), who, at) !== signature) return reply(403, { message: "bad signature" });
          if (!directors[`${site} ${stick}`]?.includes(who.toLowerCase())) return reply(403, { message: `${who} may not direct` });
        }
        if (cmd === "api.my_calendar.days") {
          const held = [{ business: "school", name: "Evening School", here: false, at: "2030-01-07 10:00", until: "2030-01-07 11:00" }];
          return reply(200, { message: { from: "2030-01-07", days: 1, businesses: [], held, clashes: [] } });
        }
        const [, app, op] = /^api\.connectors\.([a-z0-9_]+)\.(status|connection)$/.exec(cmd) ?? [];
        if (!app) return reply(200, { message: {} });
        if (!who) return reply(200, { message: { status: "error", message: "A Stick reads or sends mail only when a person asks." } });
        const has = connected.has(`${site} ${app} ${who.toLowerCase()}`);
        if (op === "status") return reply(200, { message: { connected: has } });
        return reply(200, { message: has ? { status: "error", message: `opened ${app} of ${who} at ${site}` } : { status: "error", message: "Connect this app first." } });
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;

    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-asker-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-asker-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    for (const [tenant, site] of [["hub", "platform.usesticks.com"], ["acme", "acme.usesticks.com"], ["globex", "globex.usesticks.com"]] as const) {
      tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY });
      await setTenantPulsar(handles.sql, tenant, pulsarUrl);
    }
    ann = await signIn("acme", "Ann@acme.co");
    ben = await signIn("acme", "ben@acme.co", "admin");
    sam = await hire("acme", "Sam", ann);
    lebo = await hire("acme", "Lebo", ann);
    // Ann connected Gmail, Ben connected Xero, both in Acme.
    connected.add("acme.usesticks.com gmail ann@acme.co");
    connected.add("acme.usesticks.com xero ben@acme.co");
    await syncDirectors();
  }, 600_000);

  beforeEach(() => {
    calls = [];
    forgetConnectedApps();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("each person of a business gets their own apps from the same Stick, and not the other's", async () => {
    expect(await offered(sam, await makeRun(sam, ann))).toEqual(["gmail"]);
    expect(await offered(sam, await makeRun(sam, ben))).toEqual(["xero"]);
    // Pulsar was told their own names, never the engine's made-up address.
    expect([...new Set(calls.map((c) => c.who))].sort()).toEqual(["Ann@acme.co", "ben@acme.co"]);
  });

  it("a call opens the asker's connection and no one else's", async () => {
    const mine = await callTool(sam, await makeRun(sam, ann), "gmail_search");
    expect(mine.body).toContain("opened gmail of Ann@acme.co at acme.usesticks.com");
    const his = await callTool(sam, await makeRun(sam, ben), "gmail_search");
    expect(his.body).not.toContain("opened");
    expect(his.body).toContain("Gmail is not connected");
  });

  it("another business never reaches them, even for a person with the same email", async () => {
    const twin = await signIn("globex", "Ann@acme.co");
    const thabo = await hire("globex", "Thabo", twin);
    await syncDirectors();
    expect(await offered(thabo, await makeRun(thabo, twin))).toEqual([]);
    expect((await callTool(thabo, await makeRun(thabo, twin), "gmail_search")).body).not.toContain("opened");
    connected.add("globex.usesticks.com xero ann@acme.co");
    forgetConnectedApps();
    expect(await offered(thabo, await makeRun(thabo, twin))).toEqual(["xero"]);
    expect(await offered(sam, await makeRun(sam, ann))).toEqual(["gmail"]);
    // A run that names a person of the other business opens nothing.
    expect(await offered(thabo, await makeRun(thabo, ann))).toEqual([]);
    expect(calls.some((c) => c.site === "globex.usesticks.com" && c.cmd.includes("gmail.connection") && c.who === "ann@acme.co")).toBe(false);
  });

  it("opens nothing when nobody, or somebody else, asked", async () => {
    const run = await makeRun(sam, ann);
    expect(await offered(sam, run, true)).toEqual([]);
    expect(await offered(sam, undefined)).toEqual([]);
    expect(await offered(sam, await makeRun(lebo, ann))).toEqual([]); // another Stick's run
    expect(await offered(sam, await makeRun(sam, ann, "tickets"))).toEqual([]); // two people in the space
    expect((await callTool(sam, run, "gmail_search", true)).body).not.toContain("opened");
    expect(calls.every((c) => c.who === undefined)).toBe(true);
  });

  it("a Stick asked by another Stick opens the apps of the person who asked first", async () => {
    const first = await makeRun(sam, ann);
    const passed = await makeRun(lebo, ann, "bot_message", await messageFrom(sam, first, lebo));
    expect(await offered(lebo, passed)).toEqual(["gmail"]);
    // From a chat app, where anyone may have written.
    const outside = await makeRun(sam, ann, "messaging");
    const passedOutside = await makeRun(lebo, ann, "bot_message", await messageFrom(sam, outside, lebo));
    expect(await offered(lebo, passedOutside)).toEqual([]);
    // From another business's Stick, which wakes this one as its own person.
    const twin = engineUserId(tenants.globex!, "Ann@acme.co");
    const theirs = await hire("globex", "Zola", twin);
    const crossed = await makeRun(lebo, ann, "bot_message", await messageFrom(theirs, await makeRun(theirs, twin), lebo));
    expect(await offered(lebo, crossed)).toEqual([]);
  });

  it("a chief of staff looks up when the owner is free, only for who asks, and names no other business where others read (agent queue item 782)", async () => {
    const solo = await registerTenant(handles.sql, { tenant: "bakery", site: "bakery.usesticks.com", company: "Bakery", publicKey: PUBLIC_KEY });
    tenants.bakery = solo;
    await setTenantPulsar(handles.sql, "bakery", `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`);
    const thabo = await signIn("bakery", "thabo@bakery.co");
    const chief = await hire("bakery", "Naledi", thabo);
    const clerk = await hire("bakery", "Kabelo", thabo);
    await handles.sql(`UPDATE bots SET description = 'Chief of Staff' WHERE id = $1`, [chief]);
    await syncDirectors();
    calls = [];
    const look = async (stick: string, by: string, someoneElse = false) => callTool(stick, await makeRun(stick, by), "owner_free_time", someoneElse, { day: "2030-01-07" });
    const mine = await look(chief, thabo);
    expect(mine.status, mine.body).toBe(200);
    expect(mine.body).toContain("Evening School");
    expect(calls).toEqual([{ site: "bakery.usesticks.com", cmd: "api.my_calendar.days", who: "thabo@bakery.co" }]);
    // Another Stick, or somebody else's words in that chat: nothing is read.
    expect((await look(clerk, thabo)).status).toBe(403);
    expect((await look(chief, thabo, true)).status).toBe(403);
    expect(calls).toHaveLength(1);
    // A colleague who can read the chat learns of no other business.
    await signIn("bakery", "zanele@bakery.co", "member");
    const read = await look(chief, thabo);
    expect(read.status).toBe(200);
    expect(read.body).toContain("not free");
    expect(read.body).not.toContain("Evening School");
  });

  it("a person who left the business is nobody to its Sticks", async () => {
    const cy = await signIn("acme", "cy@acme.co", "admin");
    connected.add("acme.usesticks.com gmail cy@acme.co");
    await syncDirectors();
    const run = await makeRun(sam, cy);
    expect(await offered(sam, run)).toEqual(["gmail"]);
    await handles.sql(`DELETE FROM member WHERE "userId" = $1`, [cy]);
    forgetConnectedApps();
    expect(await offered(sam, run)).toEqual([]);
  });

  it("the sign-up stand-in is nobody, and is never named to Pulsar", async () => {
    const started = await startOnboardingSession(handles.sql, "onboarding-token-0393", AUTH_SECRET, new Date(), { tenant: "newco", site: "newco.usesticks.com", company: "Newco", aiEnabled: true });
    tenants.newco = await registerTenant(handles.sql, { tenant: "newco", site: "newco.usesticks.com", company: "Newco", publicKey: PUBLIC_KEY });
    await saveStickToken(handles.sql, started.stickId, stickUserName(started.stickId), `stk_${started.stickId}`, ENGINE_SECRET);
    const zodwa = await signIn("newco", "zodwa@newco.co");
    expect((await sticksWithDirectors(handles.sql)).find((s) => s.id === started.stickId)?.people).toEqual(["zodwa@newco.co"]);
    const standIn = (await prisma.bot.findUniqueOrThrow({ where: { id: started.stickId } })).userId;
    expect(standIn).not.toBe(zodwa);
    calls = [];
    expect(await offered(started.stickId, await makeRun(started.stickId, standIn))).toEqual([]);
    expect(calls.every((c) => c.who === undefined)).toBe(true);
  });

  it("the platform's owner keeps their apps in Sticks Platforms, and has their own in a business they link", async () => {
    const owner = await signIn("hub", "Administrator");
    const mandy = await hire("hub", "Mandy", owner);
    connected.add(`platform.usesticks.com gmail ${RAY}`);
    const linked = await signIn("acme", RAY, "admin");
    connected.add(`acme.usesticks.com xero ${RAY}`);
    await syncDirectors();
    expect(await offered(mandy, await makeRun(mandy, owner))).toEqual(["gmail"]);
    expect(await offered(sam, await makeRun(sam, linked))).toEqual(["xero"]);
    expect([...new Set(calls.map((c) => c.who))]).toEqual([RAY]);
    // A business's own Administrator goes by that name, not by the platform owner's email.
    const admin = await signIn("acme", "Administrator");
    await syncDirectors();
    calls = [];
    expect(await offered(sam, await makeRun(sam, admin))).toEqual([]);
    expect([...new Set(calls.map((c) => c.who))]).toEqual(["Administrator"]);
  });

  it("a renamed Stick is told to its own business's Pulsar by its new name (agent queue item 949)", async () => {
    const zola = await hire("acme", "Zola", ann);
    await syncDirectors();
    expect(names[`acme.usesticks.com ${zola}`]).toBe("Zola");
    await handles.sql(`UPDATE bots SET name = 'Thandi' WHERE id = $1`, [zola]);
    await syncDirectors();
    expect(names[`acme.usesticks.com ${zola}`]).toBe("Thandi");
    expect(Object.keys(names).filter((key) => key.endsWith(zola))).toEqual([`acme.usesticks.com ${zola}`]);
  });

  it("the people named to Pulsar as directors are the names people sign in with", async () => {
    const all = (await sticksWithDirectors(handles.sql)).flatMap((s) => s.people);
    expect(all).toContain("ann@acme.co");
    expect(all.some((p) => p.endsWith(".invalid") || p.includes("/"))).toBe(false);
  });
});
