import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { PERSON_GATEWAY_PATH, personGateway } from "./person-gateway.js";
import { platformCallerOf } from "./platform-callers.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { sessionTokenFrom } from "./pulsar-session.js";
import type { NodeEnv } from "./serve.js";
import { hasSharedTenants, pulsarSiteForSession, registerTenant } from "./tenants.js";

// Agent queue item 130, on a real Postgres: one person links two businesses and signs in to each. Each session's
// Pulsar calls go to the platform address with that session's own business named; a business's own person's calls
// still go to their business's address with nothing added.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0130";
const AUTH_SECRET = "auth-secret-for-tests-" + "0130-0130-0130";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const RAY = "ray@usesticks.com";
const PLATFORM = "platform.usesticks.com";

describe("a platform administrator's Pulsar calls on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let nonce = 0;

  /** Signs in and returns the session's bearer value. */
  const signIn = async (tenant: string, user: string, role: string, platformSite?: string) => {
    const now = Math.floor(Date.now() / 1000);
    const body = { tenant, user, role, exp: now + 300, ...(platformSite ? { platform_site: platformSite } : {}) };
    const envelope = signEnvelope(body, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: `${tenant}.usesticks.com` }, nowSeconds: now, nonce: `n${(nonce += 1)}`,
    });
    const front = pulsarFront(handles.app, {
      query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: {},
    });
    const authorization = `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    const res = await front.fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization } }), {} as NodeEnv);
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  };

  /** One call through the person gateway; what Pulsar would be sent. */
  const callAs = async (bearer: string) => {
    const sent: Array<{ site?: string; host?: string; space?: string }> = [];
    const request = new Request(`https://engine.example${PERSON_GATEWAY_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "x-pulsar-token": "abc", "content-type": "application/json" },
      body: JSON.stringify({ cmd: "api.goals.list" }),
    });
    const res = await personGateway(request, {
      query: handles.sql,
      pulsarUrl: "http://pulsar:8000",
      siteForSession: (raw) => pulsarSiteForSession(handles.sql, raw),
      sharedTenants: () => hasSharedTenants(handles.sql),
      platformCaller: (raw) => platformCallerOf(handles.sql, raw),
      fetchForSite: (site, host) => async (_url, init) => {
        sent.push({ site, host, space: init.headers?.["x-pulsar-space"] });
        return new Response("{}", { status: 200 });
      },
    });
    expect(res.status).toBe(200);
    return sent[0];
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-callers-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-callers-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    for (const tenant of ["acme", "globex"]) {
      await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: publicRaw });
    }
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("names each session's own business, and only for a platform administrator", async () => {
    const acme = await signIn("acme", RAY, "Sticks Admin", PLATFORM);
    const globex = await signIn("globex", RAY, "Sticks Admin", PLATFORM);
    const owner = await signIn("acme", "owner@acme.co", "Sticks Owner");
    expect(await callAs(acme)).toEqual({ site: "acme.usesticks.com", host: PLATFORM, space: "acme" });
    expect(await callAs(globex)).toEqual({ site: "globex.usesticks.com", host: PLATFORM, space: "globex" });
    expect(await callAs(owner)).toEqual({ site: "acme.usesticks.com", host: undefined, space: undefined });

    // Later an ordinary person of acme only: their next sign-in clears it there, and nowhere else.
    await signIn("acme", RAY, "Sticks Admin");
    expect(await callAs(acme)).toEqual({ site: "acme.usesticks.com", host: undefined, space: undefined });
    expect((await callAs(globex))?.space).toBe("globex");
    // An unknown session names no business.
    expect(await platformCallerOf(handles.sql, "nobody")).toBeUndefined();
    expect(await platformCallerOf(handles.sql, sessionTokenFrom(new Headers({ authorization: `Bearer ${globex}` }))!)).toEqual({ platformSite: PLATFORM, business: "globex" });
  });
});
