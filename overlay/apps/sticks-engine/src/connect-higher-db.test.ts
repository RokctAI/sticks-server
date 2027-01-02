import { generateKeyPairSync, randomBytes } from "node:crypto";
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
import { ASKED_HIGHER } from "./connect-card.js";
import { forgetConnectedApps } from "./connected-apps.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { stickUserName } from "./pulsar-signing.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// GitHub belongs to Sticks Platforms when one person owns it and the business too: the business's Stick asks the senior chief
// of staff, who asks the person once (Ray 2026-12-28). On a real Postgres with the engine's own routes and tables; Pulsar is
// a stand-in that says who owns what. All people and businesses are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "higher";
const AUTH_SECRET = "auth-secret-for-tests-" + "higher-higher-higher";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const RAY = "ray@platform.test";
const HUB = "sticks-platforms";

describe("an app that belongs to Sticks Platforms is asked for by the senior chief of staff", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  let pulsarUrl = "";
  const tenants: Record<string, Tenant> = {};
  const people: Record<string, string> = {};
  const chief: Record<string, string> = {};
  /** The businesses that Ray owns beside Sticks Platforms, by Pulsar's word, and what is lent to each. */
  let his = new Set<string>();
  let lent: Record<string, string[]> = {};

  const signUp = async (tenant: string, users: string[]) => {
    const site = `${tenant}.usesticks.com`;
    const { stickId } = await startOnboardingSession(handles.sql, `onboarding-token-higher-${tenant}`, AUTH_SECRET, new Date(), { tenant, site, company: tenant, aiEnabled: true });
    const t = (tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY }));
    await setTenantPulsar(handles.sql, tenant, pulsarUrl);
    await saveStickToken(handles.sql, stickId, stickUserName(stickId), `stk_${stickId}`, ENGINE_SECRET);
    await keepAsChiefOfStaff(handles.sql, stickId, true);
    chief[tenant] = stickId;
    for (const user of users) {
      const id = engineUserId(t, user);
      await openPulsarSession(handles.sql, { user, role: "owner", tenant, guest: false }, AUTH_SECRET, new Date(), { orgId: t.orgId, spaceId: t.spaceId, userId: id, userPrefix: t.userPrefix, platform: t.platform });
      people[`${tenant} ${user}`] = id;
    }
  };
  const connectApp = async (tenant: string, who = RAY, app = "github") => {
    const userId = people[`${tenant} ${who}`]!;
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: chief[tenant]! }, include: { thread: true } });
    const at = { spaceId: bot.spaceId, botId: bot.id, threadId: bot.thread!.id, userId, status: "completed" };
    const task = await prisma.task.create({ data: { ...at, prompt: "test" } });
    const run = await prisma.run.create({ data: { ...at, trigger: "user", taskId: task.id } });
    const res = await handles.app.request("/internal/connect-card", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${ENGINE_SECRET}` },
      body: JSON.stringify({ stick_id: bot.id, thread_id: run.threadId, run_id: run.id, someone_else: false, app }),
    });
    return ((await res.json()) as { result: Record<string, unknown> }).result;
  };
  type Row = { bot_id: string; user_id: string; run_id: string; message_id: string; answer: string | null };
  const rows = async (tenant: string) => (await handles.sql(`SELECT * FROM sticks_connect_card WHERE bot_id = $1 ORDER BY created_at`, [chief[tenant]])) as Row[];
  const chat = async (tenant: string) => (await prisma.message.findMany({ where: { thread: { botId: chief[tenant]! } }, orderBy: { seq: "asc" } })).map((m) => JSON.stringify(m.blocks));
  const startedAgain = async (tenant: string) => (await prisma.run.findMany({ where: { botId: chief[tenant]!, trigger: "follow_up" } })).length;
  const answer = async (row: Row, action: string) => {
    for (const hook of askAnswerHooks) if (await hook({ spaceId: tenants[HUB]!.spaceId, runId: row.run_id, messageId: row.message_id, answeredByUserId: people[`${HUB} ${RAY}`]!, answer: action } as never)) return true;
    return false;
  };
  const install = (tenant: string) => handles.sql(`INSERT INTO sticks_github_installs (org_id, installation_id, account) VALUES ($1, 71, 'platform')`, [tenants[tenant]!.orgId]);

  beforeAll(async () => {
    vi.stubEnv("HUB_ADMIN_EMAIL", RAY);
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const { cmd = "" } = JSON.parse(raw || "{}") as { cmd?: string };
        const site = String(req.headers.host).split(".")[0]!;
        const ray = req.headers["x-requested-by"] === RAY && his.has(site);
        res.setHeader("content-type", "application/json");
        const message = cmd === "api.shared_apps.lent" ? { above: ray, lent: ray && lent[site] ? [{ home: HUB, name: "Sticks Platforms", repos: lent[site] }] : [] } : {};
        res.end(JSON.stringify(req.url === "/sticks/directors" ? { ok: true } : { message }));
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-higher-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    for (const [name, value] of [["id", "1"], ["private_key", key], ["slug", "sticks-test"], ["client_id", "c"], ["client_secret", "s"]]) await writeFile(join(secrets, `github_app_${name}`), value!);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-higher-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl, HUB_ADMIN_EMAIL: RAY },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    vi.stubEnv("STICKS_SECRETS_DIR", secrets);
    await signUp(HUB, ["Administrator"]); // what the hub calls its own administrator
    people[`${HUB} ${RAY}`] = people[`${HUB} Administrator`]!;
    await signUp("acme", [RAY, "ann@acme.co"]);
    await signUp("lebo", [RAY]);
    await signUp("customer", [RAY]);
    await handles.sql(`UPDATE bots SET "spawnKey" = $2, "userId" = $3 WHERE id = $1`, [chief[HUB], SENIOR_CHIEF_SPAWN_KEY, people[`${HUB} ${RAY}`]]);
  }, 600_000);

  beforeEach(async () => {
    forgetConnectedApps();
    his = new Set(["acme", "lebo"]);
    lent = {};
    for (const table of ["sticks_connect_card", "sticks_github_installs"]) await handles.sql(`DELETE FROM ${table}`, []).catch(() => undefined);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    askAnswerHooks.length = 0;
    sticksRunNotes.length = 0;
  });

  it("two businesses ask, one card shows, in the senior chief's own chat only", async () => {
    const before = { acme: (await chat("acme")).length, lebo: (await chat("lebo")).length };
    expect(await connectApp("acme")).toEqual(ASKED_HIGHER);
    expect(await connectApp("lebo")).toEqual(ASKED_HIGHER);
    expect(await connectApp("acme")).toEqual(ASKED_HIGHER);
    expect((await rows(HUB)).length).toBe(1);
    expect((await chat(HUB)).filter((m) => m.includes("connect_github")).length).toBe(1);
    expect((await chat(HUB)).at(-1)).toContain("needs GitHub");
    expect({ acme: (await chat("acme")).length, lebo: (await chat("lebo")).length }).toEqual(before);
    expect([(await rows("acme")).length, (await rows("lebo")).length]).toEqual([1, 1]);
  });

  it("once it is connected up there the senior chief says how to share it, and a business goes on only when it may use it", async () => {
    await connectApp("acme");
    await connectApp("lebo");
    await install(HUB);
    expect(await answer((await rows(HUB))[0]!, "connect_github")).toBe(true);
    const said = (await chat(HUB)).at(-1)!;
    for (const part of ["acme", "lebo", "Share with my businesses"]) expect(said).toContain(part);
    expect(await startedAgain("acme")).toBe(0);
    lent = { acme: ["platform/site"] };
    const look = async () => handles.app.request("/internal/connect-card/look", { method: "POST" });
    expect((await look()).status).toBe(401);
    expect(await connectApp("acme")).toMatchObject({ connected: true });
    expect(await connectApp("lebo")).toEqual(ASKED_HIGHER); // nothing was shared with this one
  });

  it("a no up there is a no for today", async () => {
    await connectApp("acme");
    expect(await answer((await rows(HUB))[0]!, "not_now")).toBe(true);
    expect(await connectApp("lebo")).toMatchObject({ card_shown: false, note: expect.stringContaining("not now") });
    expect((await rows(HUB)).length).toBe(1);
  });

  it("a customer's business and anybody else keep the business's own card, and the senior chief hears nothing", async () => {
    const before = (await chat(HUB)).length;
    expect(await connectApp("customer")).toMatchObject({ card_shown: true });
    expect(await connectApp("acme", "ann@acme.co")).toMatchObject({ card_shown: true });
    his.delete("acme"); // sold: from the next ask on
    expect(await connectApp("acme")).toMatchObject({ card_shown: true });
    expect((await chat(HUB)).length).toBe(before);
    expect(await rows(HUB)).toEqual([]);
  });

  it("in Sticks Platforms itself the card is its own", async () => {
    expect(await connectApp(HUB)).toMatchObject({ card_shown: true });
    expect((await chat(HUB)).at(-1)).toContain("GitHub isn't connected");
  });
});
