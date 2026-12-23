import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { saveOnboardingToken } from "./hub-onboarding.js";
import { openPulsarSession } from "./pulsar-session.js";
import { engineUserId, PLATFORM_BUSINESS_TENANT, registerTenant, type Tenant } from "./tenants.js";

// Agent queue item 585, on a real database with the engine's own routes and a stand-in hub: on an engine that several
// businesses share, the one onboarding kept for the engine is the hub's. All names are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0585";
const AUTH_SECRET = "auth-secret-for-tests-" + "0585-0585-0585";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

describe("the engine's one onboarding on a shared engine (agent queue item 585)", () => {
  let pg: DisposablePostgres;
  let hub: Server;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  const asked: string[] = [];
  const tenants: Record<string, Tenant> = {};

  const signIn = async (tenant: string, user: string) => {
    const t = tenants[tenant]!;
    const session = await openPulsarSession(handles.sql, { user, role: "owner", tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId: engineUserId(t, user), userPrefix: t.userPrefix, platform: t.platform,
    });
    return session.bearer;
  };
  const call = (tool: string, bearer?: string) =>
    handles.app.request(`/internal/onboarding/${tool}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify({ key: "name", answer: "Changed" }),
    });

  beforeAll(async () => {
    hub = createServer((req, res) => {
      let text = "";
      req.on("data", (chunk) => (text += chunk));
      req.on("end", () => {
        asked.push((JSON.parse(text) as { cmd: string }).cmd);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ message: { answers: "the hub's" } }));
      });
    });
    await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-onboarding-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-onboarding-data-"));
    handles = await startEngine({
      env: {
        STICKS_DATABASE_URL: uri.toString(),
        STICKS_ENGINE_URL: "https://engine.example.com",
        STICKS_HUB_ONBOARDING: "1",
        STICKS_HUB_URL: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`,
      },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    for (const tenant of [PLATFORM_BUSINESS_TENANT, "acme"]) {
      tenants[tenant] = await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: PUBLIC_KEY });
    }
    await saveOnboardingToken(handles.sql, "onboarding-token-of-the-hub");
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((resolve) => hub.close(resolve));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("answers nobody of another business", async () => {
    const ann = await signIn("acme", "ann@acme.co");
    for (const tool of ["state", "save-answer", "finish"]) {
      expect((await call(tool)).status, tool).toBe(401);
      const res = await call(tool, ann);
      expect(res.status, tool).toBe(403);
      expect(await res.text()).not.toContain("the hub's");
    }
    expect(asked).toEqual([]);
  });

  it("the hub's own people still can", async () => {
    const res = await call("state", await signIn(PLATFORM_BUSINESS_TENANT, "boss@usesticks.com"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: { answers: "the hub's" } });
    expect(asked).toEqual(["control:onboarding_state"]);
  });
});
