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
import { ensureHubTeamSpace, ensureSeniorChiefOfStaff, SENIOR_CHIEF_WORDS_NOW } from "./hub-team.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { sessionTokenFrom } from "./pulsar-session.js";
import type { NodeEnv } from "./serve.js";
import { ensureStickAccounts } from "./stick-account-ensure.js";
import { registerTenant } from "./tenants.js";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";

// The senior chief of staff and the chiefs of staff (chief-talk.ts, Ray 2026-12-28: "senior chief of staff can't talk to any
// chief of staff yet") on a real Postgres, through the engine's own routes. Hub is the platform's own business, with the hub
// team's space and its senior chief of staff beside it; globex is another business of Ray's, initech somebody else's. A
// stand-in plays Pulsar, and the Sticks' words are written by hand: no model runs.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1229";
const AUTH_SECRET = "auth-secret-for-tests-" + "1229-1229-1229";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const RAY = "ray@hub.example";
/** What Pulsar calls Ray there: "Administrator" in Sticks Platforms (core test_chief_talk.py holds the same). */
const named = (tenant: string) => (tenant === "hub" ? "Administrator" : RAY);
const site = (tenant: string) => `${tenant}.usesticks.com`;

describe("the senior chief of staff and the chiefs of staff on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let pulsar: Server;
  let nonce = 0;
  const sticks: Record<string, string> = {};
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
  const ask = (tenant: string, message: string, more: Record<string, unknown> = {}, secret?: string) =>
    post("/internal/chiefs/ask", { site: site(tenant), message, user: named(tenant), text: "How many lessons have no teacher?", ...more }, secret);
  const heard = (tenant: string, note: string, more: Record<string, unknown> = {}, secret?: string) =>
    post("/internal/chiefs/heard", { site: site(tenant), note, user: named(tenant), text: "Naledi of Globex answers:\nTwo", ...more }, secret);
  /** The runs a Stick got from a message, and how many of them the engine started with nobody asking (run-from.ts). */
  const runs = async (name: string) =>
    ((await handles.sql(
      `SELECT f.from_run_id AS from FROM runs r JOIN tasks t ON t.id = r."taskId" LEFT JOIN sticks_run_from f ON f.run_id = r.id WHERE r."botId" = $1 AND r.trigger = 'follow_up' ORDER BY r."createdAt"`,
      [sticks[name]],
    )) as Array<{ from: string | null }>);
  const messages = async (name: string) =>
    Number(((await handles.sql(`SELECT count(*)::int AS n FROM messages m JOIN threads t ON t.id = m."threadId" WHERE t."botId" = $1 AND m.role = 'bot'`, [sticks[name]])) as Array<{ n: number }>)[0]!.n);
  const tool = async (name: string, called: string, args: Record<string, unknown>, more: Record<string, unknown> = {}) => {
    const [thread] = (await handles.sql(`SELECT id FROM threads WHERE "botId" = $1`, [sticks[name]])) as Array<{ id: string }>;
    return post("/internal/stick-tools/call", { stick_id: sticks[name], thread_id: thread!.id, tool: called, args, ...more });
  };
  /** The notes that a turn of this Stick starts with. */
  const notes = async (name: string) => {
    const [t] = (await handles.sql(`SELECT id, "spaceId", "userId" FROM threads WHERE "botId" = $1`, [sticks[name]])) as Array<{ id: string; spaceId: string; userId: string }>;
    const run = { runId: "none", botId: sticks[name]!, threadId: t!.id, spaceId: t!.spaceId, userId: t!.userId, trigger: "user", prompt: "x", model: { id: "none", provider: "none" } };
    const said = await Promise.all(sticksRunNotes.map((n) => Promise.resolve(n(run as never)).catch(() => undefined)));
    return said.filter((n): n is string => typeof n === "string" && n.includes("on this team now")).join("\n");
  };
  const hidden = async (name: string) => {
    const res = await handles.app.request(`/internal/stick-tools/hidden?stick=${sticks[name]}`, { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    return ((await res.json()) as { hidden: string[] }).hidden;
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
        else if (body.cmd?.startsWith("api.chiefs.")) {
          // The senior chief's own runs read the companies for their note (team-note.ts), whenever they come round.
          if (body.cmd !== "api.chiefs.companies") asked.push({ who: String(req.headers["x-requested-by"] ?? ""), site: String(req.headers["x-sticks-site"] ?? req.headers.host), stick: String(req.headers.authorization).replace("token stk_", ""), cmd: body.cmd, payload: body.payload ?? {} });
          const said: Record<string, unknown> = {
            "api.chiefs.companies": { companies: [{ company: "Hub", waiting: 0 }, { company: "Globex", waiting: 0 }] },
            "api.chiefs.answer": { told: 1, heard: { site: site("hub"), note: "n-tool", user: "Administrator", text: "Naledi of Globex answers:\nTwo", ...(body.payload?.message ? {} : { note: "n-news", news: 1 }) } },
            "api.chiefs.reply": { company: "Hub", wake: { site: site("hub"), message: "m-reply", user: "Administrator", text: "Yes", reply: 1 } },
          };
          out = { message: said[body.cmd] ?? {} };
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
    secrets = await mkdtemp(join(tmpdir(), "sticks-chief-talk-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-chief-talk-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example", STICKS_PULSAR_URL: pulsarUrl, HUB_ADMIN_EMAIL: RAY },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    for (const tenant of ["hub", "globex", "initech"]) {
      await registerTenant(handles.sql, { tenant, site: site(tenant), company: tenant, publicKey: publicRaw });
      await setTenantPulsar(handles.sql, tenant, pulsarUrl);
    }
    const [atHub, atGlobex, someone] = [await signIn("hub", "Administrator"), await signIn("globex", RAY), await signIn("initech", "gia@initech.co")];
    // The chiefs that those sign-ins made (new-business-chief.ts) make room for the ones hired here.
    await handles.sql(`DELETE FROM bots WHERE "spawnKey" LIKE 'chief-of-staff:%'`);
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
    expect((await ask("hub", "m0", {}, "someone-else")).status).toBe(401);
    expect((await heard("hub", "n0", {}, "someone-else")).status).toBe(401);
    expect((await ask("nobody", "m0")).status).toBe(404);
    expect([(await ask("hub", "")).status, (await heard("hub", "n0", { text: " " })).status]).toEqual([400, 400]);
  }, 60_000);

  it("wakes that business's own chief once, as work nobody there asked for, and nobody in a business of somebody else", async () => {
    expect(await Promise.all([ask("globex", "m1"), ask("globex", "m1"), ask("hub", "m2")])).toEqual(Array(3).fill({ status: 200, body: { status: "woken" } }));
    expect(await ask("initech", "m3")).toEqual({ status: 200, body: { status: "nobody" } });
    const got = await runs("globexchief");
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ from: "nobody-asked" });
    expect([(await runs("hubchief")).length, (await runs("senior")).length, (await runs("theirchief")).length, (await runs("bookkeeper")).length]).toEqual([1, 0, 0, 0]);
  }, 60_000);

  it("a chief's answer stands in the senior chief's chat once, and starts nobody", async () => {
    const before = await messages("senior");
    const r = await tool("globexchief", "answer_senior_chief", { message: "m1", text: "Two" });
    expect(r, JSON.stringify(r.body)).toMatchObject({ status: 200, body: { result: { told: true } } });
    expect(asked.at(-1)).toMatchObject({ site: site("globex"), stick: sticks.globexchief, cmd: "api.chiefs.answer", payload: { message: "m1", text: "Two" } });
    expect(await heard("hub", "n-tool")).toEqual({ status: 200, body: { status: "told" } }); // Pulsar says it again later
    expect([(await messages("senior")) - before, (await runs("senior")).length]).toEqual([1, 0]);
    expect((await heard("globex", "n2")).body).toEqual({ status: "nobody" });
    expect((await heard("hub", "n2", { user: "gia@initech.co" })).body).toEqual({ status: "nobody" });
  }, 60_000);

  it("what a chief brings by itself stands in the senior chief's chat and wakes it once, and its reply wakes that chief", async () => {
    const [said, was] = [await messages("senior"), (await runs("hubchief")).length];
    const r = await tool("globexchief", "answer_senior_chief", { text: "May I move the open day?" });
    expect(r, JSON.stringify(r.body)).toMatchObject({ status: 200, body: { result: { told: true } } });
    expect(await heard("hub", "n-news", { news: 1 })).toEqual({ status: 200, body: { status: "told" } }); // Pulsar says it again later
    expect([(await runs("senior")).length, (await runs("senior"))[0]]).toEqual([1, { from: "nobody-asked" }]);
    expect((await messages("senior")) - said).toBeGreaterThanOrEqual(1); // the words themselves, and what its run says
    const back = await tool("senior", "answer_chief", { message: "n-news", text: "Yes" });
    expect(back, JSON.stringify(back.body)).toMatchObject({ status: 200, body: { result: { sent: true } } });
    expect(asked.at(-1)).toMatchObject({ stick: sticks.senior, cmd: "api.chiefs.reply", payload: { message: "n-news", text: "Yes" } });
    expect((await runs("hubchief")).length - was).toBe(1); // the hub's own name for Ray finds his chief there too
    // In another business "Administrator" is nobody.
    expect([(await ask("globex", "m8", { user: "Administrator" })).body, (await heard("globex", "n8", { user: "Administrator" })).body]).toEqual([{ status: "nobody" }, { status: "nobody" }]);
  }, 60_000);

  it("nobody else has either tool, and without its owner's word the senior chief sends nothing", async () => {
    const before = asked.length;
    for (const name of ["bookkeeper", "senior"]) expect((await tool(name, "answer_senior_chief", { text: "x" })).status).toBe(403);
    for (const name of ["globexchief", "senior"]) expect((await tool(name, "ask_chief", { do: "ask", to: "Globex", text: "Hi" })).status).toBe(403);
    for (const name of ["globexchief", "hubchief", "bookkeeper"]) expect((await tool(name, "answer_chief", { message: "n-news", text: "x" })).status).toBe(403);
    expect(asked).toHaveLength(before);
    const seen = await Promise.all(["senior", "hubchief", "globexchief", "bookkeeper", "theirchief"].map(async (n) => {
      const h = await hidden(n);
      expect(h.includes("answer_chief"), n).toBe(h.includes("ask_chief"));
      expect(h.includes("business_job"), n).toBe(n === "senior"); // the rooms are Sticks Platforms' own, and that has its own chief
      return [n, !h.includes("ask_chief"), !h.includes("answer_senior_chief")];
    }));
    expect(seen).toEqual([["senior", true, false], ["hubchief", false, true], ["globexchief", false, true], ["bookkeeper", false, false], ["theirchief", false, false]]);
  }, 60_000);

  it("every Stick hears who is on its team, and the senior chief alone which companies it reaches", async () => {
    const senior = await notes("senior");
    expect(senior).toContain("Senior chief of staff, you");
    expect(senior).toContain("reach with ask_chief: Hub; Globex.");
    const chief = await notes("globexchief");
    expect(chief).toContain("bookkeeper (Bookkeeper)");
    expect(chief).toContain("whom you reach with answer_senior_chief");
    expect(chief).not.toMatch(/ask_chief|theirchief/);
    for (const name of ["bookkeeper", "theirchief"]) expect(await notes(name), name).not.toMatch(/senior/i); // no Stick but a chief of the owner's own
  }, 60_000);

  it("the words a senior chief was made with are renewed, and what its owner wrote stays", async () => {
    const [was, now] = SENIOR_CHIEF_WORDS_NOW[0]!;
    await handles.sql(`UPDATE bots SET instructions = $2 WHERE id = $1`, [sticks.senior, `Call me Ray. ${was} Mine.`]);
    const [at] = (await handles.sql(`SELECT "spaceId", "userId" FROM bots WHERE id = $1`, [sticks.senior])) as Array<{ spaceId: string; userId: string }>;
    await ensureSeniorChiefOfStaff(handles.sql, at!.spaceId, at!.userId);
    const [row] = (await handles.sql(`SELECT instructions FROM bots WHERE id = $1`, [sticks.senior])) as Array<{ instructions: string }>;
    expect(row!.instructions).toBe(`Call me Ray. ${now} Mine.`);
  }, 60_000);
});
