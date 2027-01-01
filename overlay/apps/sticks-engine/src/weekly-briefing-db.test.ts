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
import { newBusinessChiefId } from "./new-business-chief.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { sessionTokenFrom } from "./pulsar-session.js";
import type { NodeEnv } from "./serve.js";
import { ensureStickAccounts } from "./stick-account-ensure.js";
import { registerTenant } from "./tenants.js";
import { BRIEF_NAME, ensureMorningBrief } from "./lead-stick.js";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";
import { routineGates } from "../../../packages/adapters/src/runs/assembly/run-routines.ts";
import { giveRoutine } from "./given-routines.js";
import { REVIEW_CRON, REVIEW_NAME, REVIEW_PROMPT } from "./weekly-review.js";

// The morning briefing (Ray 2026-12-28: "Let them not send if senior is there") on a real Postgres, through the engine's own
// routes, gates and notes. Hub is the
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

describe("the morning briefing on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let pulsar: Server;
  let nonce = 0;
  const sticks: Record<string, string> = {};
  const bearers: Record<string, string> = {};
  /** What Pulsar answers: for which Sticks it says that they report to the senior one, and what came in. */
  let joined: unknown = {};
  let today: unknown = {};
  const asked: Array<{ who: string; site: string; stick: string; cmd: string; payload: Record<string, unknown> }> = [];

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
    post("/internal/briefings/ask", { site: site(tenant), briefing, user: named(tenant), ...more }, secret);
  /** What Pulsar calls Ray there: "Administrator" in Sticks Platforms (core test_business_briefings.py holds the same). */
  const named = (tenant: string) => (tenant === "hub" ? "Administrator" : RAY);
  const when = (tenant: string, user = named(tenant), secret?: string) => post("/internal/briefings/when", { site: site(tenant), user }, secret);
  const routine = async (name: string, called = BRIEF_NAME) =>
    ((await handles.sql(`SELECT id, "botId" FROM routines WHERE "botId" = $1 AND name = $2`, [sticks[name], called])) as Array<{ id: string; botId: string }>)[0]!;
  /** Whether a Stick's own morning brief comes when it is due. */
  const comes = async (name: string) => {
    const mine = await routine(name);
    for (const gate of routineGates) if (!(await gate(mine as never, new Date()))) return false;
    return true;
  };
  /** The notes that a scheduled task starts with. */
  const notes = async (name: string, called = BRIEF_NAME) => {
    const { id } = await routine(name, called);
    const [t] = (await handles.sql(`SELECT id, "spaceId", "userId" FROM threads WHERE "botId" = $1`, [sticks[name]])) as Array<{ id: string; spaceId: string; userId: string }>;
    const [task] = (await handles.sql(`INSERT INTO tasks (id, "spaceId", "botId", "threadId", "userId", prompt, status, "createdAt", "updatedAt") VALUES (gen_random_uuid(), $1, $2, $3, $4, 'x', 'completed', now(), now()) RETURNING id`, [t!.spaceId, sticks[name], t!.id, t!.userId])) as Array<{ id: string }>;
    const [run] = (await handles.sql(
      `INSERT INTO runs (id, "spaceId", "botId", "threadId", "taskId", "userId", status, trigger, "routineId", "createdAt", "updatedAt") VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'completed', 'routine', $6, now(), now()) RETURNING id`,
      [t!.spaceId, sticks[name], t!.id, task!.id, t!.userId, id],
    )) as Array<{ id: string }>;
    const run0 = { runId: run!.id, botId: sticks[name]!, threadId: t!.id, spaceId: t!.spaceId, userId: t!.userId, trigger: "routine", prompt: "x", model: { id: "none", provider: "none" }, tools: [] };
    const said = await Promise.all(sticksRunNotes.map((n) => Promise.resolve(n(run0 as never)).catch(() => undefined)));
    return said.filter((n): n is string => typeof n === "string" && /reports|senior chief/.test(n)).join("\n");
  };
  /** The runs that a chief got for a report: in the name of its own morning brief, so they open what that brief may open. */
  const runs = async (name: string) => ((await handles.sql(`SELECT r.id FROM runs r JOIN routines o ON o.id = r."routineId" AND o.name = '${BRIEF_NAME}' WHERE r."botId" = $1 AND r.trigger = 'routine'`, [sticks[name]])) as unknown[]).length;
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
          asked.push({ who: String(req.headers["x-requested-by"] ?? ""), site: String(req.headers["x-sticks-site"] ?? req.headers.host), stick: String(req.headers.authorization).replace("token stk_", ""), cmd: body.cmd, payload: body.payload ?? {} });
          out = { message: body.cmd.endsWith("joined") ? joined : body.cmd.endsWith("today") ? today : { briefing: body.payload?.briefing, lines: 1 } };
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
    Object.assign(bearers, { hub: atHub.bearer, globex: atGlobex.bearer, initech: someone.bearer });
    const [org] = (await handles.sql(`SELECT org_id FROM sticks_tenants WHERE tenant = 'hub'`)) as Array<{ org_id: string }>;
    const senior = await ensureSeniorChiefOfStaff(handles.sql, await ensureHubTeamSpace(handles.sql, org!.org_id, atHub.userId), atHub.userId);
    sticks.senior = senior.id;
    // The platform's own business has its lead Stick as chief, made at the owner's first sign-in.
    const [own] = (await handles.sql(`SELECT id FROM bots WHERE "spawnKey" = $1`, [LEAD_SPAWN_KEY])) as Array<{ id: string }>;
    sticks.hubchief = own!.id;
    // This test hires its own chiefs, so the ones that an owner's first sign-in makes (new-business-chief.ts) go again.
    const spaces = (await handles.sql(`SELECT space_id FROM sticks_tenants WHERE tenant <> 'hub'`)) as Array<{ space_id: string }>;
    for (const at of spaces) await handles.sql(`DELETE FROM bots WHERE id = $1`, [newBusinessChiefId(at.space_id)]);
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
    await ensureMorningBrief(handles.sql, "Africa/Johannesburg", async () => undefined);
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
    expect((await when("hub", RAY, "someone-else")).status).toBe(401);
    expect((await ask("nobody", "b1")).status).toBe(404);
    expect((await ask("hub", "")).status).toBe(400);
    expect((await when("hub", " ")).status).toBe(400);
  }, 60_000);

  it("asks each business's own chief of staff once, never the senior one, and nobody in a business of somebody else", async () => {
    expect(await Promise.all([ask("hub", "b1"), ask("hub", "b1"), ask("globex", "b2")])).toEqual(Array(3).fill({ status: 200, body: { status: "woken" } }));
    expect(await ask("initech", "b3")).toEqual({ status: 200, body: { status: "nobody" } });
    expect([await runs("hubchief"), await runs("globexchief"), await runs("senior"), await runs("theirchief"), await runs("bookkeeper")]).toEqual([1, 1, 0, 0, 0]);
  }, 60_000);

  it("a chief hands its lists in with its tool; no other Stick does", async () => {
    const r = await tool("globexchief", { do: "hand_in", briefing: "b2", attention: ["Two lessons have no teacher yet"] });
    expect(r, JSON.stringify(r.body)).toMatchObject({ status: 200, body: { result: { handed_in: true } } });
    expect(asked.at(-1)).toMatchObject({ site: site("globex"), stick: sticks.globexchief, cmd: "api.briefings.hand_in", payload: { briefing: "b2", on_track: [], attention: ["Two lessons have no teacher yet"], needs_owner: [] } });
    for (const name of ["bookkeeper", "senior"]) expect((await tool(name, { do: "hand_in", briefing: "b2", attention: ["x"] })).status).toBe(403);
    // Nobody asked for it in this run, so the senior chief changes nothing either.
    expect((await tool("senior", { do: "leave_out", business: "Globex" })).status).toBe(403);
    expect(asked.filter((a) => !/joined|today/.test(a.cmd))).toHaveLength(1);
  }, 60_000);

  it("says when the senior chief of staff's own brief is near, to nobody about somebody else", async () => {
    const at = (minutes: number) => handles.sql(`UPDATE routines SET "nextRunAt" = now() + $2 * interval '1 minute' WHERE "botId" = $1 AND name = $3`, [sticks.senior, minutes, BRIEF_NAME]);
    await at(30);
    expect(await when("hub")).toEqual({ status: 200, body: { status: "due" } });
    expect(await when("hub", RAY)).toEqual({ status: 200, body: { status: "due" } });
    expect([(await when("hub", "gia@initech.co")).body, (await when("globex")).body]).toEqual([{ status: "nobody" }, { status: "nobody" }]);
    // The name counts in Sticks Platforms alone: in another business "Administrator" is nobody's senior chief, and nobody's chief.
    expect([(await when("globex", "Administrator")).body, (await ask("globex", "b9", { user: "Administrator" })).body]).toEqual([{ status: "nobody" }, { status: "nobody" }]);
    await at(90);
    expect((await when("hub")).body).toEqual({ status: "later" });
    await handles.sql(`UPDATE routines SET active = false WHERE "botId" = $1`, [sticks.senior]);
    expect((await when("hub")).body).toEqual({ status: "nobody" });
    await handles.sql(`UPDATE routines SET active = true WHERE "botId" = $1`, [sticks.senior]);
  }, 60_000);

  it("a chief gives no brief of its own only while Pulsar says that it reports to the senior one", async () => {
    joined = { joined: true };
    expect([await comes("globexchief"), await comes("senior")]).toEqual([false, true]);
    expect(asked.at(-1)).toMatchObject({ who: RAY, site: site("globex"), stick: sticks.globexchief, cmd: "api.briefings.joined" });
    joined = { joined: false };
    expect(await comes("theirchief")).toBe(true); // an owner without a senior chief of staff
    expect(asked.at(-1)).toMatchObject({ who: "gia@initech.co", site: site("initech"), stick: sticks.theirchief });
    joined = {}; // a Pulsar that doesn't know the call, or didn't answer
    expect(await comes("hubchief")).toBe(true);
    joined = { joined: true };
    expect(await comes("hubchief")).toBe(false);
  }, 60_000);

  it("the phone waits for the senior chief's brief alone", async () => {
    const brief = async (tenant: string) => {
      const res = await handles.app.request("/internal/phone-notes", { headers: { authorization: `Bearer ${bearers[tenant]}` } });
      return ((await res.json()) as { brief: { stick: string } | null }).brief?.stick ?? null;
    };
    expect([await brief("hub"), await brief("globex"), await brief("initech")]).toEqual([sticks.senior, null, sticks.theirchief]);
  }, 60_000);

  it("the senior chief's own brief holds the reports, and nobody else's does", async () => {
    today = { day: "2026-12-28", monday: false, businesses: 2, task: TASK };
    const note = await notes("senior");
    expect(note).toContain(TASK);
    expect(asked.at(-1)).toMatchObject({ who: RAY, site: site("hub"), stick: sticks.senior, cmd: "api.briefings.today" });
    expect([await notes("theirchief"), await notes("globexchief")]).toEqual(["", ""]);
    today = { day: "2026-12-28", monday: false, businesses: 0, task: "" };
    expect(await notes("senior")).toBe("");
    today = {};
    expect(await notes("senior")).toContain("could not be read just now");
  }, 60_000);

  it("a chief that reports leaves the note to its owner out of the weekly review", async () => {
    for (const name of ["globexchief", "theirchief"]) {
      const [lead] = (await handles.sql(`SELECT id, "spaceId", "userId" FROM bots WHERE id = $1`, [sticks[name]])) as Array<{ id: string; spaceId: string; userId: string }>;
      await giveRoutine(handles.sql, lead!, { name: REVIEW_NAME, prompt: REVIEW_PROMPT, cron: REVIEW_CRON, timezone: "Africa/Johannesburg", notify: true, leads: false }, async () => undefined, new Date());
    }
    expect(await notes("globexchief", REVIEW_NAME)).toContain("leave step 4 of this review out");
    expect(await notes("theirchief", REVIEW_NAME)).toBe("");
  }, 60_000);
});
