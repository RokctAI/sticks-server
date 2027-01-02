import { createPublicKey, createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { ensureInstallsTable } from "./github-app.js";
import { LessonsPass } from "./lessons-pass.js";
import { openPulsarSession } from "./pulsar-session.js";
import { GITHUB_TOOL_NAMES } from "./stick-tools.js";
import { engineUserId, HUB_TENANT, registerTenant, type Tenant } from "./tenants.js";

// The hub's GitHub connection gives this server's Pulsar a short pass to Supacharge's lessons, and nobody else anything
// (Ray 2026-12-27, "Build it so it uses hub connection"), on a real Postgres. GitHub is a stand-in.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0447";
const AUTH_SECRET = "auth-secret-for-tests-" + "0447-0447-0447";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const PASS = "made-up-pass";
const HOUR = 60 * 60_000;
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const config = { appId: "1", privateKey: rsa, slug: "sticks", clientId: "Iv1", clientSecret: "made-up" };

describe("the pass to the lessons", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let hub: Tenant;
  let school: Tenant;
  let asked: Array<{ path: string; body: unknown; authorization: string }> = [];
  let github: () => Response = () => new Response("{}", { status: 500 });

  const good = (more: Record<string, unknown> = {}, ends = Date.now() + HOUR) =>
    new Response(JSON.stringify({ token: PASS, expires_at: new Date(ends).toISOString(), permissions: { contents: "read", metadata: "read" }, repositories: [{ full_name: "RokctAI/lessons" }], ...more }), { status: 201 });
  const fetcher = async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
    asked.push({ path: url.replace("https://api.github.com", ""), body: JSON.parse(init?.body ?? "null"), authorization: init?.headers?.authorization ?? "" });
    return github();
  };
  /** A pass maker of its own, so no test reads what another one kept. */
  const maker = (now = () => Date.now()) => new LessonsPass(config, handles.sql, fetcher as never, now);
  const connect = async (t: Tenant, id: number, account: string) => {
    await handles.sql(`INSERT INTO sticks_github_installs (org_id, installation_id, account) VALUES ($1, $2, $3)`, [t.orgId, id, account]);
  };
  const route = async (authorization?: string, body: unknown = {}, method = "POST") => {
    const res = await handles.app.request("/internal/lessons/pass", { method, headers: { "content-type": "application/json", origin: ORIGIN, ...(authorization ? { authorization } : {}) }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, text: await res.text(), cache: res.headers.get("cache-control") };
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-lessons-secrets-"));
    const files = { db_password: password, content_key: randomBytes(32).toString("base64"), engine_secret: ENGINE_SECRET, github_app_id: "1", github_app_private_key: rsa, github_app_slug: "sticks", github_app_client_id: "Iv1", github_app_client_secret: "made-up" };
    for (const [name, value] of Object.entries(files)) await writeFile(join(secrets, name), value);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-lessons-data-"));
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) =>
      String(url).startsWith("https://api.github.com") ? fetcher(String(url), init as never) : real(url as string, init));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    hub = await registerTenant(handles.sql, { tenant: HUB_TENANT, site: "platform.usesticks.com", company: "Sticks Platforms", publicKey: PUBLIC_KEY });
    school = await registerTenant(handles.sql, { tenant: "school", site: "school.usesticks.com", company: "A school", publicKey: PUBLIC_KEY });
    await ensureInstallsTable(handles.sql);
  }, 240_000);
  beforeEach(async () => {
    asked = [];
    github = good;
    await handles.sql(`DELETE FROM sticks_github_installs`);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await handles?.stop();
    await pg?.stop();
    for (const d of [secrets, dataDir]) if (d) await rm(d, { recursive: true, force: true });
  });

  it("asks GitHub for the lessons only, to read only, as the hub's connection", async () => {
    // Neither the first nor the newest account the hub connected, but the one that holds the lessons.
    await connect(hub, 4, "an-account");
    await connect(hub, 5, "rokctai");
    await connect(hub, 6, "another-account");
    expect((await maker().get()).token).toBe(PASS);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ path: "/app/installations/5/access_tokens", body: { repositories: ["lessons"], permissions: { contents: "read" } } });
    const [head, claims, sig] = asked[0]!.authorization.replace("Bearer ", "").split(".");
    expect(createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(createPublicKey(rsa), Buffer.from(sig!, "base64url"))).toBe(true);
  });

  it("gives nothing while the hub has connected only other accounts", async () => {
    await connect(hub, 4, "an-account");
    await expect(maker().get()).rejects.toMatchObject({ status: 404 });
    expect(asked).toEqual([]);
  });

  it("gives nothing from another business's connection, even to the same account", async () => {
    await connect(school, 9, "RokctAI");
    await expect(maker().get()).rejects.toMatchObject({ status: 404 });
    expect(asked).toEqual([]);
  });

  it("refuses a pass that opens more than the lessons", async () => {
    await connect(hub, 5, "RokctAI");
    for (const more of [
      { permissions: { contents: "write", metadata: "read" } },
      { permissions: { contents: "read", issues: "read" } },
      { permissions: undefined },
      { repositories: [{ full_name: "RokctAI/lessons" }, { full_name: "RokctAI/agent" }] },
      { repositories: [{ full_name: "RokctAI/agent" }] },
      { repositories: undefined },
    ]) {
      github = () => good(more);
      const refused = await maker().get().catch((error: Error) => error);
      expect(refused, JSON.stringify(more)).toMatchObject({ status: 502 });
      expect(String((refused as Error).message)).not.toContain(PASS);
    }
  });

  it("keeps a pass until ten minutes before its end, and drops it when the hub disconnects", async () => {
    await connect(hub, 5, "RokctAI");
    const start = Date.now();
    let now = start;
    github = () => good({}, now + HOUR);
    const pass = maker(() => now);
    await pass.get();
    now = start + 49 * 60_000;
    await pass.get();
    expect(asked).toHaveLength(1);
    now = start + 51 * 60_000;
    await pass.get();
    expect(asked).toHaveLength(2);
    await handles.sql(`DELETE FROM sticks_github_installs`);
    await expect(pass.get()).rejects.toMatchObject({ status: 404 });
  });

  it("says in plain words what is missing, and never what GitHub said", async () => {
    await expect(new LessonsPass(undefined, handles.sql, fetcher as never).get()).rejects.toMatchObject({ status: 503 });
    await connect(hub, 5, "RokctAI");
    for (const [status, ours] of [[404, 403], [422, 403], [401, 502], [500, 502]] as const) {
      github = () => new Response(JSON.stringify({ message: "words of GitHub's" }), { status });
      const refused = (await maker().get().catch((error) => error)) as { status: number; message: string };
      expect(refused.status, String(status)).toBe(ours);
      expect(refused.message).not.toContain("words of GitHub's");
    }
  });

  it("the route answers the server's Pulsar and no person, in the hub or in a business", async () => {
    await connect(hub, 5, "RokctAI");
    const bearers = [undefined, "Bearer wrong"] as Array<string | undefined>;
    for (const t of [hub, school]) {
      const s = await openPulsarSession(handles.sql, { user: "ann", role: "owner", tenant: t.tenant, guest: false } as never, AUTH_SECRET, new Date(), { orgId: t.orgId, spaceId: t.spaceId, userId: engineUserId(t, "ann"), userPrefix: t.userPrefix, platform: t.platform });
      bearers.push(`Bearer ${s.bearer}`);
    }
    for (const b of bearers) {
      const refused = await route(b);
      expect(refused.status).toBe(401);
      expect(refused.text).not.toContain(PASS);
    }
    expect(asked).toEqual([]);
    // What a caller writes in the body changes nothing.
    const got = await route(`Bearer ${ENGINE_SECRET}`, { repositories: ["agent"], permissions: { contents: "write" }, site: "school.usesticks.com" });
    expect(got).toMatchObject({ status: 200, cache: "no-store" });
    expect(JSON.parse(got.text)).toEqual({ token: PASS, expires_at: expect.any(String) });
    expect(asked.map((a) => a.body)).toEqual([{ repositories: ["lessons"], permissions: { contents: "read" } }]);
  });

  it("no tool of a Stick reaches it", async () => {
    expect([...GITHUB_TOOL_NAMES].filter((name) => /lesson|pass/i.test(name))).toEqual([]);
    const res = await handles.app.request("/internal/github/pass", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ENGINE_SECRET}`, "x-sticks-stick": "some-stick" }, body: "{}" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toContain(PASS);
  });
});
