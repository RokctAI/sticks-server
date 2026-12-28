import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickSetup } from "./stick-setup.js";
import { eraseDueTenants, eraseTenant, LeaveRefused } from "./tenant-leave.js";
import { countTenantRows } from "./tenant-rename.js";
import { engineUserId, knownTenant, nameIsFree, registerTenant, type Tenant } from "./tenants.js";
import { CORRECTION_WORDS_TABLE_SQL } from "./corrections.js";
import { JOB_FEEDBACK_ASKS_TABLE_SQL } from "./job-feedback-tables.js";

// Agent queue items 466 and 467 on a real Postgres with the engine's own tables, routes and upstream's own deletion: a
// business that leaves is stopped, and after its days everything of it is erased, and nothing of another's. All made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0467";
const AUTH_SECRET = "auth-secret-for-tests-" + "0467-0467-0467";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const DAY = 24 * 60 * 60_000;

describe("a business that leaves, on a real database (agent queue items 466 and 467)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  const tenants: Record<string, Tenant> = {};
  const spaces: Record<string, string> = {};
  const sticks: Record<string, string> = {};

  /** A business with two people, a Stick with a chat and a regular job, a run under way and an app for everyone. */
  const business = async (tenant: string) => {
    const t = await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: PUBLIC_KEY });
    tenants[tenant] = t;
    spaces[tenant] = t.spaceId;
    const people = [];
    for (const [user, role] of [["ann@shop.example", "owner"], ["ben@shop.example", "member"]] as const) {
      const userId = engineUserId(t, user);
      await openPulsarSession(handles.sql, { user, role, tenant, guest: false }, AUTH_SECRET, new Date(), {
        orgId: t.orgId, spaceId: t.spaceId, userId, userPrefix: t.userPrefix, platform: t.platform,
      });
      people.push(userId);
    }
    const [userId] = people as [string];
    const botId = randomUUID();
    sticks[tenant] = botId;
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Sam', 'Works', '', '#A97EFE', now(), now())`,
      [botId, t.spaceId, userId],
    );
    const at = { spaceId: t.spaceId, userId, botId };
    await ensureStickSetup(handles.sql, { id: botId, spaceId: t.spaceId, userId });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId } });
    await prisma.message.create({ data: { threadId: thread.id, seq: 1000, role: "user", authorUserId: userId, blocks: [{ kind: "text", text: `Secret plan of ${tenant}` }] } });
    await prisma.routine.create({
      data: { ...at, threadId: thread.id, name: "Morning", prompt: "Check.", crons: ["0 * * * *"], active: true, nextRunAt: new Date(Date.now() + DAY) },
    });
    const task = await prisma.task.create({ data: { ...at, threadId: thread.id, prompt: "Under way", status: "queued" } });
    await prisma.run.create({ data: { ...at, threadId: thread.id, taskId: task.id, trigger: "user", status: "queued" } });
    await prisma.connection.create({
      data: { organizationId: t.orgId, connectorId: "composio", provider: "notion", displayName: "Notion", status: "connected", providerRef: `acct_${tenant}` },
    });
    await handles.sql(`INSERT INTO sticks_site_features (site, features) VALUES ($1, '{}') ON CONFLICT DO NOTHING`, [t.site]).catch(() => undefined);
    // Rows that no column of SCOPES ties to a business (tenant-leave.ts OTHER_ROWS).
    await handles.sql(`INSERT INTO sticks_harness_events (kind, stick, thread, reason) VALUES ('tool_failure', $1, $2, 'made up')`, [botId, thread.id]);
    await handles.sql(CORRECTION_WORDS_TABLE_SQL);
    await handles.sql(`INSERT INTO sticks_correction_words (run, stick, kinds, first_words, right_words) VALUES ('r', $1, 'figure', 'sealed', 'sealed')`, [botId]);
    await handles.sql(JOB_FEEDBACK_ASKS_TABLE_SQL);
    for (const person of ["ann@shop.example", `only@${tenant}.example`]) {
      await handles.sql(`INSERT INTO sticks_job_feedback_asks (person, message_id, shown_at) VALUES ($1, 'm', now()) ON CONFLICT DO NOTHING`, [person]);
    }
    const only = engineUserId(t, `only@${tenant}.example`);
    await openPulsarSession(handles.sql, { user: `only@${tenant}.example`, role: "member", tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId: only, userPrefix: t.userPrefix, platform: t.platform,
    });
    await nameIsFree(handles.sql, t, "left@shop.example");
  };
  /** The rows of OTHER_ROWS that still say something about a business, by its Stick, organization or people. */
  const words = async (tenant: string) => {
    const t = tenants[tenant]!;
    const n = async (sql: string, values: unknown[]) => ((await handles.sql(`SELECT count(*)::int AS n FROM ${sql}`, values)) as Array<{ n: number }>)[0]!.n;
    return {
      events: await n(`sticks_harness_events WHERE stick = $1`, [sticks[tenant]]),
      corrections: await n(`sticks_correction_words WHERE stick = $1`, [sticks[tenant]]),
      former: await n(`sticks_former_people WHERE starts_with(first_id, $1)`, [`${t.userPrefix}/`]),
      asked: await n(`sticks_job_feedback_asks WHERE person = $1`, [`only@${tenant}.example`]),
    };
  };
  const leave = (body: unknown, secret = ENGINE_SECRET) =>
    handles.app.request("/internal/tenants/leave", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const hooks = { pause: async () => undefined, deleteOrganization: (u: string, o: string) => handles.deleteOrganization(u, o) };
  /** What is there for a business, as the rename counts it: every table with a column that ties a row to it. */
  const rowsOf = async (tenant: string) => {
    const t = tenants[tenant]!;
    const counts = await countTenantRows(handles.sql, t.orgId, t.userPrefix);
    return Object.fromEntries(Object.entries(counts).filter(([k, n]) => n > 0 && !/^(audit_events|sticks_tenants_leaving)\./.test(k)));
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-leave-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-leave-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    for (const tenant of ["acme", "globex", "initech", "sticks-platforms"]) await business(tenant);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("switched off, its Sticks stop and its people are signed out; nothing is erased", async () => {
    const others = await rowsOf("globex");
    const res = await leave({ site: "acme.usesticks.com" });
    expect([res.status, await res.json()]).toEqual([200, { erase_at: null, erased: false }]);
    const space = await prisma.space.findUniqueOrThrow({ where: { id: spaces.acme! } });
    expect(space.pausedAt).not.toBeNull();
    expect((await prisma.run.findMany({ where: { spaceId: spaces.acme! }, select: { status: true } })).map((r) => r.status)).toEqual(["cancelled"]);
    expect(await prisma.session.count({ where: { userId: { startsWith: "acme/" } } })).toBe(0);
    expect(await prisma.message.count({ where: { thread: { spaceId: spaces.acme! } } })).toBe(1);
    expect(await rowsOf("globex")).toEqual(others);
    expect((await prisma.space.findUniqueOrThrow({ where: { id: spaces.globex! } })).pausedAt).toBeNull();
  });

  it("its chats stay for the days asked, then everything of it goes, and another business keeps all of its own", async () => {
    const others = await rowsOf("globex");
    const othersWords = await words("globex");
    expect(await words("acme")).toEqual({ events: 1, corrections: 1, former: 1, asked: 1 });
    const { erase_at } = (await (await leave({ site: "acme.usesticks.com", keep_days: 30 })).json()) as { erase_at: string };
    expect(Math.round((Date.parse(erase_at) - Date.now()) / DAY)).toBe(30);
    expect(await eraseDueTenants(handles.sql, hooks, new Date(Date.now() + 29 * DAY))).toEqual({ erased: [], failed: [] });
    expect(await prisma.message.count({ where: { thread: { spaceId: spaces.acme! } } })).toBe(1);

    const enqueue = vi.spyOn(handles.jobs, "enqueue");
    // The privacy policy says "within 30 days": the look two hours before they are over erases it.
    expect(await eraseDueTenants(handles.sql, hooks, new Date(Date.now() + 30 * DAY - 2 * 3_600_000))).toEqual({ erased: ["acme.usesticks.com"], failed: [] });
    enqueue.mockRestore();
    expect(await rowsOf("acme")).toEqual({});
    expect(await words("acme")).toEqual({ events: 0, corrections: 0, former: 0, asked: 0 });
    expect(await words("globex")).toEqual(othersWords);
    // Somebody with an account in another business is still asked no more than once a week.
    expect(await handles.sql(`SELECT 1 FROM sticks_job_feedback_asks WHERE person = 'ann@shop.example'`)).toHaveLength(1);
    // Whoever has the name in a business that starts again is nobody's successor.
    expect(engineUserId(tenants.acme!, "left@shop.example")).toBe("acme/left@shop.example");
    expect(await prisma.space.count({ where: { id: spaces.acme! } })).toBe(0);
    expect(await prisma.organization.count({ where: { name: "Leaving" } })).toBe(0);
    expect(knownTenant("acme.usesticks.com")).toBeUndefined();
    expect(await rowsOf("globex")).toEqual(others);
    // Asked again, there is nothing to do.
    expect(await (await leave({ site: "acme.usesticks.com", keep_days: 30 })).json()).toEqual({ erase_at: null, erased: true });
  });

  it("one that was cut off is finished at the next look", async () => {
    await leave({ site: "globex.usesticks.com", keep_days: 1 });
    const later = new Date(Date.now() + 2 * DAY);
    const broken = { ...hooks, deleteOrganization: async () => Promise.reject(new Error("the provider did not answer")) };
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await eraseDueTenants(handles.sql, broken, later)).toEqual({ erased: [], failed: [{ site: "globex.usesticks.com", error: "the provider did not answer" }] });
    log.mockRestore();
    expect(await eraseDueTenants(handles.sql, hooks, later)).toEqual({ erased: ["globex.usesticks.com"], failed: [] });
    expect(await rowsOf("globex")).toEqual({});
  });

  it("with no days it is erased at once", async () => {
    expect((await leave({ site: "initech.usesticks.com", keep_days: 0 })).status).toBe(200);
    await vi.waitFor(async () => expect(await rowsOf("initech")).toEqual({}), { timeout: 60_000, interval: 250 });
  }, 90_000);

  it("one that was erased and started again is a new business: switched off, it is not erased on the old day", async () => {
    await vi.waitFor(async () => expect(await (await leave({ site: "initech.usesticks.com", keep_days: 0 })).json()).toEqual({ erase_at: null, erased: true }), { timeout: 60_000, interval: 250 });
    const old = spaces.initech;
    await business("initech");
    expect(spaces.initech).not.toBe(old);
    expect(await (await leave({ site: "initech.usesticks.com" })).json()).toEqual({ erase_at: null, erased: false });
    expect(await eraseDueTenants(handles.sql, hooks, new Date(Date.now() + 400 * DAY))).toEqual({ erased: [], failed: [] });
    expect(await prisma.message.count({ where: { thread: { spaceId: spaces.initech! } } })).toBe(1);
    await leave({ site: "initech.usesticks.com", keep_days: 1 });
    expect(await eraseDueTenants(handles.sql, hooks, new Date(Date.now() + 2 * DAY))).toEqual({ erased: ["initech.usesticks.com"], failed: [] });
    expect(await rowsOf("initech")).toEqual({});
  }, 90_000);

  it("never the platform's own business, an address it does not know, or without the engine secret", async () => {
    const own = await rowsOf("sticks-platforms");
    expect((await leave({ site: "sticks-platforms.usesticks.com", keep_days: 0 })).status).toBe(403);
    await expect(eraseTenant(handles.sql, tenants["sticks-platforms"]!, hooks)).rejects.toThrow(LeaveRefused);
    const unknown = await leave({ site: "nobody.usesticks.com", keep_days: 0 });
    expect([unknown.status, await unknown.json()]).toEqual([404, { error: "unknown site" }]);
    expect((await leave({ site: "sticks-platforms.usesticks.com" }, "wrong")).status).toBe(401);
    expect((await leave({ keep_days: 1 })).status).toBe(400);
    expect((await leave({ site: "sticks-platforms.usesticks.com", keep_days: -1 })).status).toBe(403);
    expect(await rowsOf("sticks-platforms")).toEqual(own);
  });
});
