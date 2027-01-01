import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { newBusinessChiefId } from "./new-business-chief.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { sessionTokenFrom } from "./pulsar-session.js";
import type { NodeEnv } from "./serve.js";
import { ensureStickAccounts } from "./stick-account-ensure.js";
import { registerTenant } from "./tenants.js";

// Queue item 299 on a real Postgres, through the engine's own routes: Pulsar says another business asked something, the
// Stick the owner picked hands in its answer with its tool, and the owner hears of their rooms once in a chat. A stand-in
// plays each business's Pulsar. The Stick's own words are written by hand here: no model runs.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0299";
const AUTH_SECRET = "auth-secret-for-tests-" + "0299-0299-0299";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const ACME = "acme.usesticks.com";
const GLOBEX = "globex.usesticks.com";
const OWNERS: Record<string, string> = { [ACME]: "thabo@acme.co", [GLOBEX]: "gugu@globex.co" };

type Person = { bearer: string; userId: string };

describe("another business asks, and a Stick writes the answer, on a real database (queue item 299)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let databaseUrl: string;
  let handles: EngineHandles;
  let pulsar: Server;
  let pulsarUrl: string;
  let nonce = 0;
  const people: Record<string, Person> = {};
  const sticks: Record<string, string> = {};
  const asked: Array<{ site: string; stick: string; person: string | undefined; cmd: string; payload: Record<string, unknown> }> = [];

  const start = async () => {
    handles = await startEngine({
      env: {
        STICKS_DATABASE_URL: databaseUrl, STICKS_ENGINE_URL: "https://engine.example", STICKS_PULSAR_URL: pulsarUrl,
      },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
  };
  const signIn = async (tenant: string, user: string, role: string): Promise<Person> => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant, user, role, exp: now + 300 }, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: `${tenant}.usesticks.com` }, nowSeconds: now, nonce: `n${(nonce += 1)}`,
    });
    const front = pulsarFront(handles.app, { query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: {} });
    const authorization = `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    const res = await front.fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization } }), {} as NodeEnv);
    expect(res.status).toBe(200);
    // This test hires its own chiefs, so the one that an owner's first sign-in makes (new-business-chief.ts) goes again.
    const [at] = (await handles.sql(`SELECT space_id FROM sticks_tenants WHERE tenant = $1`, [tenant])) as Array<{ space_id: string }>;
    await handles.sql(`DELETE FROM bots WHERE id = $1`, [newBusinessChiefId(at!.space_id)]);
    const bearer = ((await res.json()) as { token: string }).token;
    const raw = sessionTokenFrom(new Headers({ authorization: `Bearer ${bearer}` }))!;
    const [row] = (await handles.sql(`SELECT "userId" FROM session WHERE token = $1`, [raw])) as Array<{ userId: string }>;
    return { bearer, userId: row!.userId };
  };
  const as = (who: string | undefined, path: string, body?: unknown) =>
    handles.app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...(who ? { authorization: `Bearer ${people[who]!.bearer}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const rpc = async <T>(who: string, procedure: string, json: unknown): Promise<T> => {
    const res = await as(who, `/rpc/${procedure}`, { json });
    const parsed = (await res.json()) as { json?: T };
    if (res.status >= 400) throw new Error(`${procedure} ${res.status}: ${JSON.stringify(parsed)}`);
    return parsed.json as T;
  };
  const hireInApp = async (who: string, name: string, description: string) => {
    sticks[name] = (await rpc<{ id: string }>(who, "bots/create", { name, description, instructions: `You are ${name}.` })).id;
  };
  const post = async (path: string, body: Record<string, unknown>, secret = ENGINE_SECRET) => {
    const res = await handles.app.request(`/internal/rooms/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const ask = (site: string, stick: string, body: Record<string, unknown> = {}, secret?: string) =>
    post("question", { site, question: "Q-1", try: 1, stick: sticks[stick] ?? stick, task: "Another business asks us something.\n\nTheir words:\n- What: Maize meal", ...body }, secret);
  const note = (site: string, body: Record<string, unknown> = {}, secret?: string) =>
    post("note", { site, note: "N-1", user: OWNERS[site], text: "Globex wants to work with you.", ...body }, secret);
  const runsOf = async (name: string) =>
    (await handles.sql(`SELECT trigger, "userId" AS person FROM runs WHERE "botId" = $1 AND trigger = 'follow_up'`, [sticks[name]])) as Array<{ trigger: string; person: string }>;
  /** The Stick's tool call, as its run sends it. */
  const handIn = async (name: string, args: Record<string, unknown>, tool = "hand_in_answer") => {
    const [thread] = (await handles.sql(`SELECT id FROM threads WHERE "botId" = $1`, [sticks[name]])) as Array<{ id: string }>;
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ENGINE_SECRET}` },
      body: JSON.stringify({ stick_id: sticks[name], thread_id: thread!.id, tool, args }),
    });
    return { status: res.status, body: (await res.json()) as { result?: Record<string, unknown>; error?: string } };
  };
  const chat = async (who: string, name: string) =>
    (await rpc<{ messages: Array<{ id: string; runId?: string | null; blocks: Array<Record<string, unknown>> }> }>(who, "threads/messages", { botId: sticks[name] })).messages;
  const said = async (who: string, name: string) => (await chat(who, name)).flatMap((m) => m.blocks).map((b) => b.text);

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { stick?: string; cmd?: string; payload?: Record<string, unknown> };
        const site = String(req.headers["x-sticks-site"] ?? req.headers.host);
        let status = 200;
        let out: unknown = { ok: false, reason: "not_found" };
        if (req.url === "/sticks/account") out = { ok: true, user: `${body.stick}@sticks.local`, token: `stk_${body.stick}` };
        else if (body.cmd?.startsWith("api.rooms.")) {
          const stick = String(req.headers.authorization).replace("token stk_", "");
          const person = req.headers["x-requested-by"] as string | undefined;
          const payload = body.payload ?? {};
          asked.push({ site, stick, person, cmd: body.cmd, payload });
          if (stick === sticks.chief && body.cmd === "api.rooms.hand_in_work") out = { message: { job: payload.job } };
          else if (stick !== sticks.bookkeeper || body.cmd !== "api.rooms.hand_in") [status, out] = [403, { message: "This question is not yours." }];
          else out = { message: { question: payload.question, text: payload.text, words: "mark" } };
        }
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;

    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    databaseUrl = uri.toString();
    secrets = await mkdtemp(join(tmpdir(), "sticks-rooms-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-rooms-data-"));
    await start();
    for (const [tenant, site] of [["acme", ACME], ["globex", GLOBEX]] as const) {
      await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: publicRaw });
      await setTenantPulsar(handles.sql, tenant, pulsarUrl);
    }
    people.thabo = await signIn("acme", "thabo@acme.co", "Sticks Owner");
    people.pat = await signIn("acme", "pat@acme.co", "Sticks Admin");
    people.gugu = await signIn("globex", "gugu@globex.co", "Sticks Owner");
    await hireInApp("thabo", "chief", "Chief of Staff");
    await hireInApp("thabo", "bookkeeper", "Bookkeeper");
    await hireInApp("gugu", "driver", "Driver");
    await ensureStickAccounts(handles.sql, ENGINE_SECRET);
  }, 900_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("is only for Pulsar, about a business it knows", async () => {
    expect((await ask(ACME, "bookkeeper", {}, "someone-else")).status).toBe(401);
    expect((await note(ACME, {}, "someone-else")).status).toBe(401);
    expect((await ask("nobody.usesticks.com", "bookkeeper")).status).toBe(404);
    expect((await ask(ACME, "bookkeeper", { task: "" })).status).toBe(400);
    expect((await note(ACME, { text: "" })).status).toBe(400);
    expect(await runsOf("bookkeeper")).toEqual([]);
  }, 60_000);

  it("starts the Stick the owner picked, once; never another business's Stick", async () => {
    // Outside its hours a Stick is left to rest, and this test runs at any hour.
    const res = await as("thabo", "/internal/duty", { stick_id: sticks.bookkeeper, always_on: true });
    expect(res.status, await res.text()).toBe(200);
    expect(await ask(ACME, "bookkeeper")).toEqual({ status: 200, body: { status: "woken" } });
    expect(await ask(ACME, "bookkeeper")).toEqual({ status: 200, body: { status: "woken" } });
    expect(await runsOf("bookkeeper")).toEqual([{ trigger: "follow_up", person: people.thabo!.userId }]);
    expect(await ask(ACME, "driver", { question: "Q-2" })).toEqual({ status: 200, body: { status: "nobody" } });
    expect(await runsOf("driver")).toEqual([]);
    expect(await runsOf("chief")).toEqual([]);
  }, 120_000);

  it("the answer goes to the business's own Pulsar as that Stick, and nothing waits in the chat", async () => {
    const answer = { question: "Q-1", answer: "R112 a bag, for 200 or more.", note: "From our price list." };
    const r = await handIn("bookkeeper", answer);
    expect(r, JSON.stringify(r.body)).toMatchObject({ status: 200, body: { result: { handed_in: true } } });
    expect(asked).toEqual([{ site: ACME, stick: sticks.bookkeeper, person: undefined, cmd: "api.rooms.hand_in", payload: { question: "Q-1", text: answer.answer, note: answer.note } }]);
    expect((await chat("thabo", "bookkeeper")).flatMap((m) => m.blocks).filter((b) => b.kind === "ask")).toEqual([]);
    expect((await handIn("chief", answer)).status).toBe(400);
  }, 60_000);

  it("tells the owner once, in their chief of staff's chat, and nobody in the other business", async () => {
    expect(await note(ACME)).toEqual({ status: 200, body: { status: "told" } });
    expect(await note(ACME)).toEqual({ status: 200, body: { status: "told" } });
    expect((await said("thabo", "chief")).filter((t) => t === "Globex wants to work with you.")).toHaveLength(1);
    expect(await said("gugu", "driver")).not.toContain("Globex wants to work with you.");
    expect(await note(GLOBEX, { user: "thabo@acme.co" })).toEqual({ status: 200, body: { status: "nobody" } });
  }, 60_000);

  it("a job from the owner's other business goes to their own chief of staff, once, and the work comes back (queue item 1004)", async () => {
    const job = (site: string, body: Record<string, unknown> = {}, secret?: string) =>
      post("job", { site, job: "J-1", try: 1, user: OWNERS[site], task: "Globex has a job for this one.\nTitle: Posts", ...body }, secret);
    expect((await job(ACME, {}, "someone-else")).status).toBe(401);
    expect((await job(ACME, { user: "" })).status).toBe(400);
    expect(await job(ACME, { user: "pat@acme.co" })).toEqual({ status: 200, body: { status: "nobody" } });
    expect(await job(GLOBEX)).toEqual({ status: 200, body: { status: "nobody" } }); // it has a driver and no chief of staff
    expect((await as("thabo", "/internal/duty", { stick_id: sticks.chief, always_on: true })).status).toBe(200);
    expect(await job(ACME)).toEqual({ status: 200, body: { status: "woken" } });
    expect(await job(ACME)).toEqual({ status: 200, body: { status: "woken" } });
    expect(await runsOf("chief")).toEqual([{ trigger: "follow_up", person: people.thabo!.userId }]);
    const r = await handIn("chief", { do: "hand_in", job: "J-1", text: "1. We open on 13 January." }, "business_job");
    expect(r, JSON.stringify(r.body)).toMatchObject({ status: 200, body: { result: { handed_in: true } } });
    expect(asked.at(-1)).toMatchObject({ site: ACME, stick: sticks.chief, cmd: "api.rooms.hand_in_work", payload: { job: "J-1", text: "1. We open on 13 January." } });
    expect((await handIn("bookkeeper", { do: "hand_in", job: "J-1", text: "x" }, "business_job")).status).toBe(403);
  }, 120_000);
});
