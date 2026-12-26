import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { DutyStore } from "./duty.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { ensureHubTeamSpace, ensureSeniorChiefOfStaff } from "./hub-team.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { sessionTokenFrom } from "./pulsar-session.js";
import type { NodeEnv } from "./serve.js";
import { ensureStickAccounts } from "./stick-account-ensure.js";
import { registerTenant } from "./tenants.js";

// The weekly briefing (Ray 2026-12-26: "Yes, weekly") on a real Postgres, through the engine's own routes. Hub is the
// platform's own business, with the hub team's space and its senior chief of staff beside it; globex is another business of
// Ray's. A stand-in plays Pulsar, and the Sticks' words are written by hand: no model runs.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1226";
const AUTH_SECRET = "auth-secret-for-tests-" + "1226-1226-1226";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const RAY = "ray@hub.example";
const site = (tenant: string) => `${tenant}.usesticks.com`;
const TASK = "Business: Hub\nOn track:\n- Paid\n\nNothing came in from: Globex";

describe("the weekly briefing on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let pulsar: Server;
  let nonce = 0;
  const sticks: Record<string, string> = {};
  const asked: Array<{ site: string; stick: string; cmd: string; payload: Record<string, unknown> }> = [];

  const signIn = async (tenant: string, user: string) => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant, user, role: "Sticks Owner", exp: now + 300 }, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: site(tenant) }, nowSeconds: now, nonce: `n${(nonce += 1)}`,
    });
    const front = pulsarFront(handles.app, { query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: {} });
    const authorization = `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    const res = await front.fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization } }), {} as NodeEnv);
    expect(res.status).toBe(200);
    const bearer = ((await res.json()) as { token: string }).token;
    const raw = sessionTokenFrom(new Headers({ authorization: `Bearer ${bearer}` }))!;
    const [row] = (await handles.sql(`SELECT "userId" FROM session WHERE token = $1`, [raw])) as Array<{ userId: string }>;
    return { bearer, userId: row!.userId };
  };
  const hire = async (bearer: string, name: string, description: string) => {
    const res = await handles.app.request("/rpc/bots/create", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ json: { name, description, instructions: `You are ${name}.` } }),
    });
    sticks[name] = ((await res.json()) as { json: { id: string } }).json.id;
  };
  const post = async (path: string, body: Record<string, unknown>, secret = ENGINE_SECRET) => {
    const res = await handles.app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const ask = (tenant: string, briefing: string, more: Record<string, unknown> = {}, secret?: string) =>
    post("/internal/briefings/ask", { site: site(tenant), briefing, user: RAY, ...more }, secret);
  const read = (tenant: string, more: Record<string, unknown> = {}, secret?: string) =>
    post("/internal/briefings/read", { site: site(tenant), week: "2026-12-28", user: RAY, task: TASK, ...more }, secret);
  const runs = async (name: string) => ((await handles.sql(`SELECT id FROM runs WHERE "botId" = $1 AND trigger = 'follow_up'`, [sticks[name]])) as unknown[]).length;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const [thread] = (await handles.sql(`SELECT id FROM threads WHERE "botId" = $1`, [sticks[name]])) as Array<{ id: string }>;
    return post("/internal/stick-tools/call", { stick_id: sticks[name], thread_id: thread!.id, tool: "weekly_brief", args });
  };

  beforeAll(async () => {
    vi.stubEnv("HUB_ADMIN_EMAIL", RAY); // Pulsar names him "Administrator" in the hub and this email everywhere else
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { stick?: string; cmd?: string; payload?: Record<string, unknown> };
        let out: unknown = { ok: false, reason: "not_found" };
        if (req.url === "/sticks/account") out = { ok: true, user: `${body.stick}@sticks.local`, token: `stk_${body.stick}` };
        else if (body.cmd?.startsWith("api.briefings.")) {
          asked.push({ site: String(req.headers["x-sticks-site"] ?? req.headers.host), stick: String(req.headers.authorization).replace("token stk_", ""), cmd: body.cmd, payload: body.payload ?? {} });
          out = { message: { briefing: body.payload?.briefing, lines: 1 } };
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-briefing-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-briefing-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    for (const tenant of ["hub", "globex", "initech"]) {
      await registerTenant(handles.sql, { tenant, site: site(tenant), company: tenant, publicKey: publicRaw });
      await setTenantPulsar(handles.sql, tenant, pulsarUrl);
    }
    const [atHub, atGlobex, someone] = [await signIn("hub", "Administrator"), await signIn("globex", RAY), await signIn("initech", "gia@initech.co")];
    const [org] = (await handles.sql(`SELECT org_id FROM sticks_tenants WHERE tenant = 'hub'`)) as Array<{ org_id: string }>;
    const senior = await ensureSeniorChiefOfStaff(handles.sql, await ensureHubTeamSpace(handles.sql, org!.org_id, atHub.userId), atHub.userId);
    sticks.senior = senior.id;
    // The platform's own business has its lead Stick as chief, made at the owner's first sign-in.
    const [own] = (await handles.sql(`SELECT id FROM bots WHERE "spawnKey" = $1`, [LEAD_SPAWN_KEY])) as Array<{ id: string }>;
    sticks.hubchief = own!.id;
    await hire(atGlobex.bearer, "globexchief", "Chief of Staff");
    await hire(atGlobex.bearer, "bookkeeper", "Bookkeeper");
    await hire(someone.bearer, "theirchief", "Chief of Staff");
    await ensureStickAccounts(handles.sql, ENGINE_SECRET);
    // Outside its hours a Stick is left to rest, and this test runs at any hour.
    await new DutyStore(handles.sql).ensure();
    for (const [name, who] of [["hubchief", atHub], ["globexchief", atGlobex], ["theirchief", someone]] as const) {
      const res = await handles.app.request("/internal/duty", {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${who.bearer}` },
        body: JSON.stringify({ stick_id: sticks[name], always_on: true }),
      });
      expect(res.status, await res.text()).toBe(200);
    }
  }, 900_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("is only for Pulsar, about a business it knows", async () => {
    expect((await ask("hub", "b1", {}, "someone-else")).status).toBe(401);
    expect((await read("hub", {}, "someone-else")).status).toBe(401);
    expect((await ask("nobody", "b1")).status).toBe(404);
    expect((await ask("hub", "")).status).toBe(400);
    expect((await read("hub", { task: "" })).status).toBe(400);
  }, 60_000);

  it("asks each business's own chief of staff once, never the senior one, and nobody in a business of somebody else", async () => {
    expect(await Promise.all([ask("hub", "b1"), ask("hub", "b1"), ask("globex", "b2")])).toEqual(Array(3).fill({ status: 200, body: { status: "woken" } }));
    expect(await ask("initech", "b3")).toEqual({ status: 200, body: { status: "nobody" } });
    expect([await runs("hubchief"), await runs("globexchief"), await runs("senior"), await runs("theirchief"), await runs("bookkeeper")]).toEqual([1, 1, 0, 0, 0]);
  }, 60_000);

  it("a chief hands its lists in with its tool; no other Stick does", async () => {
    const r = await tool("globexchief", { do: "hand_in", briefing: "b2", attention: ["Two lessons have no teacher yet"] });
    expect(r, JSON.stringify(r.body)).toMatchObject({ status: 200, body: { result: { handed_in: true } } });
    expect(asked.at(-1)).toEqual({ site: site("globex"), stick: sticks.globexchief, cmd: "api.briefings.hand_in", payload: { briefing: "b2", on_track: [], attention: ["Two lessons have no teacher yet"], needs_owner: [] } });
    for (const name of ["bookkeeper", "senior"]) expect((await tool(name, { do: "hand_in", briefing: "b2", attention: ["x"] })).status).toBe(403);
    // Nobody asked for it in this run, so the senior chief changes nothing either.
    expect((await tool("senior", { do: "leave_out", business: "Globex" })).status).toBe(403);
    expect(asked).toHaveLength(1);
  }, 60_000);

  it("the senior chief of staff makes the read once a week, for its own owner", async () => {
    expect(await read("hub", { user: "gia@initech.co" })).toEqual({ status: 200, body: { status: "nobody" } });
    expect(await read("globex")).toEqual({ status: 200, body: { status: "nobody" } });
    expect(await Promise.all([read("hub"), read("hub")])).toEqual(Array(2).fill({ status: 200, body: { status: "woken" } }));
    expect(await runs("senior")).toBe(1);
    await read("hub", { week: "2027-01-04" });
    expect(await runs("senior")).toBe(2);
    expect([await runs("hubchief"), await runs("globexchief")]).toEqual([1, 1]);
  }, 60_000);
});
