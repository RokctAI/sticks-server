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
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// Agent queue item 403 on a real Postgres with the engine's own tables and route: a deleted account takes the app
// sign-ins the engine keeps for it, and nobody else's. All people are made up.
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

  /** A person who signed in and connected an app, started another sign-in and saved a login. */
  const personWithApps = async (tenant: string, user: string) => {
    const t = tenants[tenant]!;
    const userId = engineUserId(t, user);
    await openPulsarSession(handles.sql, { user, role: "owner", tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId, userPrefix: t.userPrefix, platform: t.platform,
    });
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
    for (const tenant of ["acme", "globex"]) {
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
});
