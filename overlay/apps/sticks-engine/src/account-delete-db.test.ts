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
import { stickUserName } from "./pulsar-signing.js";
import { pulsarNameOf } from "./stick-access.js";
import { sticksWithDirectors } from "./stick-account-ensure.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { ensureStickSetup } from "./stick-setup.js";
import { mintTeachLink } from "./teach-link.js";
import { engineUserId, loadTenants, registerTenant, type Tenant } from "./tenants.js";

// Agent queue item 403 on a real Postgres with the engine's own tables and route: a deleted account takes the app
// sign-ins the engine keeps for it, and nobody else's. Item 454: somebody who leaves a business is out of its Sticks at
// once. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0403";
const AUTH_SECRET = "auth-secret-for-tests-" + "0403-0403-0403";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

describe("a deleted account's app sign-ins, on a real database (agent queue item 403)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  const tenants: Record<string, Tenant> = {};

  const signIn = async (tenant: string, user: string, role: "owner" | "member" = "owner") => {
    const t = tenants[tenant]!;
    return (
      await openPulsarSession(handles.sql, { user, role, tenant, guest: false }, AUTH_SECRET, new Date(), {
        orgId: t.orgId, spaceId: t.spaceId, userId: engineUserId(t, user), userPrefix: t.userPrefix, platform: t.platform,
      })
    ).bearer;
  };
  /** A person who signed in and connected an app, started another sign-in and saved a login. */
  const personWithApps = async (tenant: string, user: string) => {
    const t = tenants[tenant]!;
    const userId = engineUserId(t, user);
    await signIn(tenant, user);
    const { spaceId } = t;
    await prisma.connection.create({
      data: { spaceId, userId, connectorId: "composio", provider: "github", displayName: "GitHub", status: "connected", providerRef: `acct_${tenant}_${user}` },
    });
    await prisma.modelOAuthSession.create({ data: { id: randomUUID(), spaceId, userId, provider: "p", scope: "s", ciphertext: "sealed" } });
    await prisma.secret.create({ data: { userId, spaceId, kind: "connector", ciphertext: "sealed" } });
    return userId;
  };
  const kept = async (userId: string) => ({
    user: await prisma.user.count({ where: { id: userId } }),
    connections: await prisma.connection.count({ where: { userId } }),
    signIns: await prisma.modelOAuthSession.count({ where: { userId } }),
    secrets: await prisma.secret.count({ where: { userId } }),
  });
  const deleteAccount = async (site: string, user: string) => {
    const res = await handles.app.request("/internal/users/delete", {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ site, user }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { deleted: boolean; emptied: boolean };
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-delete-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-delete-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    for (const tenant of ["hub", "acme", "globex"]) {
      tenants[tenant] = await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: PUBLIC_KEY });
    }
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("go with it, and a colleague's, the business's own and another business's stay", async () => {
    const ann = await personWithApps("acme", "ann@acme.co");
    const ben = await personWithApps("acme", "ben@acme.co");
    const twin = await personWithApps("globex", "ann@acme.co");
    const { orgId, spaceId } = tenants.acme!;
    await prisma.connection.create({
      data: { organizationId: orgId, connectorId: "composio", provider: "notion", displayName: "Notion", status: "connected", providerRef: "acct_company" },
    });
    const enqueue = vi.spyOn(handles.jobs, "enqueue");

    expect(await deleteAccount("acme.usesticks.com", "ann@acme.co")).toEqual({ deleted: true, emptied: false });

    expect(await kept(ann)).toEqual({ user: 0, connections: 0, signIns: 0, secrets: 0 });
    const all = { user: 1, connections: 1, signIns: 1, secrets: 1 };
    expect(await kept(ben)).toEqual(all);
    expect(await kept(twin)).toEqual(all);
    expect(await prisma.connection.count({ where: { organizationId: orgId } })).toBe(1);
    // Only hers is ended at the provider.
    const ended = enqueue.mock.calls.map(([job]) => job).filter((job) => job.name.startsWith("connection."));
    expect(ended.map((job) => [job.name, job.payload])).toEqual([
      ["connection.cleanup", { spaceId, userId: ann, connectorId: "composio", provider: "github", ref: "acct_acme_ann@acme.co" }],
    ]);
    enqueue.mockRestore();
  });

  it("asked again, nothing is left to do", async () => {
    expect(await deleteAccount("acme.usesticks.com", "ann@acme.co")).toEqual({ deleted: false, emptied: false });
  });

  // Agent queue item 454: taken off a business, or switched off there.
  const leave = (site: string, user: string, apps: boolean, secret = ENGINE_SECRET) =>
    handles.app.request("/internal/users/leave", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ site, user, apps }),
    });
  /** The status of a call only a signed-in member of the business gets an answer to. */
  const asks = async (bearer: string) =>
    (await handles.app.request("/internal/assignments/mine", { headers: { authorization: `Bearer ${bearer}` } })).status;

  /** One after another: the first call makes the assignments table. */
  const allAsk = async (bearers: string[]) => {
    const out: number[] = [];
    for (const bearer of bearers) out.push(await asks(bearer));
    return out;
  };

  it("somebody who leaves a business is out at once, keeps the rest, and their Sticks and chats stay", async () => {
    const cleo = await personWithApps("acme", "cleo@x.co");
    const elsewhere = await personWithApps("globex", "cleo@x.co");
    const [here, second, there, colleague] = [await signIn("acme", "cleo@x.co"), await signIn("acme", "cleo@x.co"), await signIn("globex", "cleo@x.co"), await signIn("acme", "ben@acme.co")];
    const stick = randomUUID();
    const { spaceId } = tenants.acme!;
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Musa', 'Works', '', '#A97EFE', now(), now())`,
      [stick, spaceId, cleo],
    );
    await ensureStickSetup(handles.sql, { id: stick, spaceId, userId: cleo });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: stick } });
    await prisma.message.create({ data: { threadId: thread.id, seq: 1, role: "user", blocks: [{ kind: "text", text: "Hello" }] } });
    const link = await mintTeachLink(handles.sql, "https://engine.example.com", stick, cleo);
    const taught = () => handles.app.request(`/teach/${stick}`, { headers: { authorization: `Bearer ${new URL(link.url).searchParams.get("t")}` } });
    expect((await taught()).status).toBe(200);
    expect(await allAsk([here, second, there, colleague])).toEqual([200, 200, 200, 200]);

    expect((await leave("acme.usesticks.com", "cleo@x.co", false, "wrong")).status).toBe(401);
    expect((await leave("nobody.usesticks.com", "cleo@x.co", false)).status).toBe(404);
    expect((await leave("acme.usesticks.com", "cleo@x.co", false)).status).toBe(200);

    expect(await allAsk([here, second, there, colleague])).toEqual([401, 401, 200, 200]);
    expect((await taught()).status).toBe(401);
    expect(await prisma.spaceMember.count({ where: { userId: cleo } })).toBe(0);
    expect(await prisma.spaceMember.count({ where: { userId: elsewhere } })).toBe(1);
    expect(await kept(cleo)).toEqual({ user: 1, connections: 1, signIns: 1, secrets: 1 });
    expect(await prisma.bot.count({ where: { id: stick } })).toBe(1);
    expect(await prisma.message.count({ where: { threadId: thread.id } })).toBe(1);

    // Let in again, they are the same person with the same chats.
    expect(await asks(await signIn("acme", "cleo@x.co"))).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: cleo } })).name).toBe("cleo@x.co");
    expect((await leave("acme.usesticks.com", "cleo@x.co", true)).status).toBe(200);
    expect(await kept(cleo)).toEqual({ user: 1, connections: 0, signIns: 0, secrets: 0 });
    expect(await kept(elsewhere)).toEqual({ user: 1, connections: 1, signIns: 1, secrets: 1 });
  });

  // Agent queue item 1130: Pulsar adds whoever is named here to the people a Stick takes orders from, every 15 minutes.
  it("somebody who made a Stick may direct it only while they are in the business", async () => {
    const dudu = engineUserId(tenants.acme!, "dudu@x.co");
    await signIn("acme", "dudu@x.co");
    await signIn("acme", "ben@acme.co");
    const stick = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Lindi', 'Works', '', '#A97EFE', now(), now())`,
      [stick, tenants.acme!.spaceId, dudu],
    );
    await saveStickToken(handles.sql, stick, stickUserName(stick), `stk_${stick}`, ENGINE_SECRET);
    const directors = async () => (await sticksWithDirectors(handles.sql)).find((s) => s.id === stick)?.people ?? [];
    expect(await directors()).toEqual(expect.arrayContaining(["ben@acme.co", "dudu@x.co"]));

    expect((await leave("acme.usesticks.com", "dudu@x.co", true)).status).toBe(200);
    expect(await directors()).not.toContain("dudu@x.co");
    expect(await directors()).toContain("ben@acme.co");

    await signIn("acme", "dudu@x.co"); // let in again
    expect(await directors()).toContain("dudu@x.co");

    await deleteAccount("acme.usesticks.com", "dudu@x.co");
    expect(await directors()).toEqual(expect.not.arrayContaining(["dudu@x.co"]));
  });

  it("who signs up next with a deleted account's email is somebody else: its Sticks and chats don't become theirs (agent queue item 1130)", async () => {
    const DINA = "dina@x.co";
    const { spaceId } = tenants.acme!;
    /** A Stick of theirs with one chat. */
    const hire = async (userId: string) => {
      const stick = randomUUID();
      await handles.sql(
        `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Musa', 'Works', '', '#A97EFE', now(), now())`,
        [stick, spaceId, userId],
      );
      await ensureStickSetup(handles.sql, { id: stick, spaceId, userId });
      await saveStickToken(handles.sql, stick, `${stick}@sticks.local`, `stk_${stick}`, ENGINE_SECRET);
      return stick;
    };
    const directors = async (stick: string) => (await sticksWithDirectors(handles.sql)).find((s) => s.id === stick)?.people.includes(DINA);
    const chats = (userId: string) => prisma.thread.count({ where: { userId } });
    const first = await personWithApps("acme", DINA);
    const elsewhere = await personWithApps("globex", DINA);
    const stick = await hire(first);
    expect([await directors(stick), await chats(first)]).toEqual([true, 1]);

    await deleteAccount("acme.usesticks.com", DINA);
    expect([await directors(stick), await chats(first)]).toEqual([false, 1]); // what they made stays with the business
    const bearer = await signIn("acme", DINA, "member"); // an owner directs every Stick
    const next = engineUserId(tenants.acme!, DINA);
    // Signed in (401 otherwise), and a member whom nobody has given a Stick yet is told so with 403.
    expect([next === first, pulsarNameOf(next), await asks(bearer)]).toEqual([false, DINA, 403]);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: next } })).name).toBe(DINA);
    const own = await hire(next);
    expect([await directors(stick), await directors(own), await chats(next)]).toEqual([false, true, 1]);

    // The same after a restart, for the third one too, and in another business nothing changed.
    await loadTenants(handles.sql);
    expect(engineUserId(tenants.acme!, DINA)).toBe(next);
    await deleteAccount("acme.usesticks.com", DINA);
    await loadTenants(handles.sql);
    expect(new Set([first, next, engineUserId(tenants.acme!, DINA)]).size).toBe(3);
    expect([engineUserId(tenants.globex!, DINA), (await kept(elsewhere)).user]).toEqual([elsewhere, 1]);
  });

  it("the platform's own administrator, Ray, is never put out of Sticks Platforms", async () => {
    const ray = await personWithApps("hub", "Administrator");
    const bearer = await signIn("hub", "Administrator");
    expect(tenants.hub!.platform).toBe(true);
    expect((await leave("hub.usesticks.com", "Administrator", true)).status).toBe(403);
    expect((await leave("acme.usesticks.com", "Administrator", true)).status).toBe(200); // that business's own, somebody else
    expect(await asks(bearer)).toBe(200);
    expect(await kept(ray)).toEqual({ user: 1, connections: 1, signIns: 1, secrets: 1 });
  });
});
