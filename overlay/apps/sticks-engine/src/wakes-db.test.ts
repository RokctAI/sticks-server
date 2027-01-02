import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { newBusinessChiefId } from "./new-business-chief.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { sessionTokenFrom } from "./pulsar-session.js";
import type { NodeEnv } from "./serve.js";
import { ensureStickAccounts } from "./stick-account-ensure.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { tenderAskStore } from "./tender-ask-store.js";
import { registerTenant } from "./tenants.js";
import { LETTER_ACTIONS } from "./wakes.js";

// Queue item 492 on a real Postgres, through the engine's own routes: Pulsar wakes a Stick for one letter, the Stick
// hands it in with its tool, the owner reads it on a card in that chat, and only the owner's press goes back to Pulsar.
// A stand-in plays each business's Pulsar; like the real one it takes a letter only from the Stick that was woken and an
// answer only from its own owner. The Stick's own words are written by hand here: no model runs.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0492";
const AUTH_SECRET = "auth-secret-for-tests-" + "0492-0492-0492";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const ACME = "acme.usesticks.com";
const GLOBEX = "globex.usesticks.com";
/** A business that signed up by itself: its chief of staff comes from the sign-up chat. */
const BAKERY = "bakery.usesticks.com";
const OWNERS: Record<string, string> = { [ACME]: "thabo@acme.co", [GLOBEX]: "gugu@globex.co", [BAKERY]: "zodwa@bakery.co" };

type Person = { bearer: string; userId: string };

describe("Pulsar wakes a Stick for one letter, on a real database (queue item 492)", () => {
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
    // Here a business starts without a Stick, so the chief that an owner's first sign-in makes (new-business-chief.ts) goes again.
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
  const wake = async (site: string, body: Record<string, unknown> = {}, secret = ENGINE_SECRET) => {
    const res = await handles.app.request("/internal/wakes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ site, wake: "WAKE-1", try: 1, job: "books", title: "An invoice is still unpaid", task: "Write the next letter.\n\nWhat we know:\n- Owed: R500.00", ...body }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const runsOf = async (name: string) =>
    (await handles.sql(`SELECT trigger, "userId" AS person FROM runs WHERE "botId" = $1 AND trigger = 'follow_up'`, [sticks[name]])) as Array<{ trigger: string; person: string }>;
  /** The Stick's tool call, as its run sends it. */
  const handIn = async (name: string, args: Record<string, unknown>) => {
    const [thread] = (await handles.sql(`SELECT id FROM threads WHERE "botId" = $1`, [sticks[name]])) as Array<{ id: string }>;
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ENGINE_SECRET}` },
      body: JSON.stringify({ stick_id: sticks[name], thread_id: thread!.id, tool: "hand_in_draft", args }),
    });
    return { status: res.status, body: (await res.json()) as { result?: Record<string, unknown>; error?: string } };
  };
  type Block = Record<string, unknown>;
  const chat = async (who: string, name: string) =>
    (await rpc<{ messages: Array<{ id: string; runId?: string | null; blocks: Block[] }> }>(who, "threads/messages", { botId: sticks[name] })).messages;
  const cards = async (name: string) => (await chat("thabo", name)).flatMap((m) => m.blocks.filter((b) => b.kind === "ask").map((b) => ({ message: m.id, block: b })));
  const openCard = async (name: string) =>
    ((await handles.sql(`SELECT run_id, message_id FROM sticks_wake_cards WHERE bot_id = $1 AND answer IS NULL`, [sticks[name]])) as Array<{ run_id: string; message_id: string }>)[0]!;
  const press = async (who: string, name: string, answer: string) => {
    const card = await openCard(name);
    return rpc(who, "threads/answer", { botId: sticks[name], runId: card.run_id, messageId: card.message_id, answer });
  };
  const LETTER = { subject: "Your invoice", message: "Hi Thandi\n\nR500.00 is still open." };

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
        else if (body.cmd?.startsWith("api.wakes.")) {
          const stick = String(req.headers.authorization).replace("token stk_", "");
          const person = req.headers["x-requested-by"] as string | undefined;
          const payload = body.payload ?? {};
          asked.push({ site, stick, person, cmd: body.cmd, payload });
          if (stick !== sticks.bookkeeper && stick !== sticks.baker) [status, out] = [403, { error: "This task is not yours." }];
          else if (body.cmd === "api.wakes.hand_in")
            out = { message: { wake: payload.wake, question: "R500.00 is still unpaid. Send this letter?", to: "thandi@example.com", subject: payload.subject, message: `${payload.message}\n\nAcme`, words: `mark of ${payload.subject}` } };
          else if (person !== OWNERS[site]) [status, out] = [403, { error: "Only the owner can say yes to a letter to a customer. Nothing was sent." }];
          else out = { message: { sent: payload.yes === 1, why: null } };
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
    secrets = await mkdtemp(join(tmpdir(), "sticks-wakes-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-wakes-data-"));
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
    expect((await wake(ACME, {}, "someone-else")).status).toBe(401);
    expect((await wake("nobody.usesticks.com")).status).toBe(404);
    expect((await wake(ACME, { job: "boss" })).status).toBe(400);
    expect(await runsOf("bookkeeper")).toEqual([]);
  }, 60_000);

  it("starts the Stick whose job it is, once; a business without one gets its first Stick", async () => {
    // Outside its hours a Stick is left to rest, and this test runs at any hour.
    for (const name of ["bookkeeper", "driver"]) {
      const res = await as(name === "driver" ? "gugu" : "thabo", "/internal/duty", { stick_id: sticks[name], always_on: true });
      expect(res.status, await res.text()).toBe(200);
    }
    expect(await wake(ACME)).toEqual({ status: 200, body: { status: "woken", stick: sticks.bookkeeper } });
    expect(await wake(ACME)).toEqual({ status: 200, body: { status: "woken", stick: sticks.bookkeeper } });
    expect(await runsOf("bookkeeper")).toEqual([{ trigger: "follow_up", person: people.thabo!.userId }]);
    // The same name in another business is that business's own wake.
    expect(await wake(GLOBEX)).toEqual({ status: 200, body: { status: "woken", stick: sticks.driver } });
    expect(await runsOf("chief")).toEqual([]);
  }, 120_000);

  it("shows the owner the whole letter on one card, and nothing is sent by the tool", async () => {
    const r = await handIn("bookkeeper", { wake: "WAKE-1", ...LETTER });
    expect(r, JSON.stringify(r.body)).toMatchObject({ status: 200, body: { result: { handed_in: true } } });
    expect(asked.map((a) => [a.site, a.stick, a.cmd])).toEqual([[ACME, sticks.bookkeeper, "api.wakes.hand_in"]]);
    const [card] = await cards("bookkeeper");
    expect(card!.block).toMatchObject({
      status: "pending", text: "R500.00 is still unpaid. Send this letter?", actions: LETTER_ACTIONS,
      outgoingDraft: { values: { kind: "email", to: "thandi@example.com", subject: "Your invoice", body: "Hi Thandi\n\nR500.00 is still open.\n\nAcme" } },
    });
    // Another Stick can't hand in for it, and no card shows.
    const other = await handIn("chief", { wake: "WAKE-1", ...LETTER });
    expect(other.status).toBe(400);
    expect(JSON.stringify(other.body)).toContain("This task is not yours."); // Pulsar's own reason, not "HTTP 403"
    expect(await cards("chief")).toEqual([]);
  }, 60_000);

  it("a second letter takes the first one's place", async () => {
    await handIn("bookkeeper", { wake: "WAKE-1", ...LETTER, subject: "About your invoice" });
    const all = await cards("bookkeeper");
    expect(all.map((c) => c.block.status).sort()).toEqual(["answered", "pending"]);
    const open = await openCard("bookkeeper");
    expect(all.find((c) => c.block.status === "pending")!.message).toBe(open.message_id);
  }, 60_000);

  it("only the owner's press goes through, once, with the mark of the words on that card", async () => {
    const before = asked.length;
    await press("gugu", "bookkeeper", "allow").catch(() => undefined);
    expect(asked.length).toBe(before);
    await press("pat", "bookkeeper", "allow").catch(() => undefined);
    expect((await cards("bookkeeper")).filter((c) => c.block.status === "pending")).toHaveLength(1);
    // As the apps' Email card answers it, with the owner's own last touch.
    const own = { kind: "email", to: "thandi@example.com", subject: "About your invoice", body: "Hi Thandi\n\nPlease call me.\n\nAcme" };
    await press("thabo", "bookkeeper", JSON.stringify({ outgoingDraft: own }));
    expect(asked.at(-1)).toEqual({
      site: ACME, stick: sticks.bookkeeper, person: "thabo@acme.co", cmd: "api.wakes.answer", payload: { wake: "WAKE-1", yes: 1, words: "mark of About your invoice", to: own.to, subject: own.subject, message: own.body },
    });
    const after = await cards("bookkeeper");
    expect(after.filter((c) => c.block.status === "pending")).toEqual([]);
    expect(after.map((c) => (c.block.outgoingDraft as { values: Block }).values.body)).toContain(own.body);
    const said = (await chat("thabo", "bookkeeper")).flatMap((m) => m.blocks).map((b) => b.text);
    expect(said).toContain("Thank you. It goes to the customer by email, in the business's name.");
  }, 60_000);

  it("a step that can't be put in words has no yes: none is taken, and the refusal denies it (queue item 759)", async () => {
    const [bot] = (await handles.sql(`SELECT id, "spaceId", "userId" FROM bots WHERE id = $1`, [sticks.chief])) as Array<{ id: string; spaceId: string; userId: string }>;
    const store = tenderAskStore({ prisma: handles.prisma, realtime: { publish: async () => {} } as never, enqueue: async () => {} });
    const block = { kind: "ask", approvalEffectId: "effect-0759", noYes: true, text: "I can't say plainly what this is for, so there is no yes here.", status: "pending", actions: [{ id: "deny", label: "OK, leave it" }] };
    const card = (await runAsSystem("test", () => store.postBlocks(bot!, [block], "test")))!;
    await runAsSystem("test", () =>
      handles.prisma.externalEffect.create({ data: { id: "effect-0759", spaceId: bot!.spaceId, runId: card.runId, kind: "pulsar_submit", idempotencyKey: "key-0759", status: "intended", request: {} } }),
    );
    const effect = async () => ((await handles.sql(`SELECT status FROM external_effects WHERE id = 'effect-0759'`, [])) as Array<{ status: string }>)[0]!.status;
    const answer = (answer: string) => rpc("thabo", "threads/answer", { botId: bot!.id, runId: card.runId, messageId: card.messageId, answer });
    for (const yes of ["allow", "always", "Go ahead"]) {
      await answer(yes).catch(() => undefined);
      expect(await effect(), yes).toBe("intended");
      expect((await cards("chief")).map((c) => c.block.status)).toEqual(["pending"]);
    }
    await answer("deny");
    expect(await effect()).toBe("denied");
  }, 60_000);

  it("a business that signed up gets its letter too, and its owner answers it in the app", async () => {
    sticks.baker = (await startOnboardingSession(handles.sql, "onboarding-token-0492", AUTH_SECRET, new Date(), { tenant: "bakery", site: BAKERY, company: "Bakery", aiEnabled: true })).stickId;
    await registerTenant(handles.sql, { tenant: "bakery", site: BAKERY, company: "Bakery", publicKey: publicRaw });
    await setTenantPulsar(handles.sql, "bakery", pulsarUrl);
    await keepAsChiefOfStaff(handles.sql, sticks.baker, true);
    people.zodwa = await signIn("bakery", "zodwa@bakery.co", "Sticks Owner");
    await ensureStickAccounts(handles.sql, ENGINE_SECRET);
    const duty = await as("zodwa", "/internal/duty", { stick_id: sticks.baker, always_on: true });
    expect(duty.status, await duty.text()).toBe(200);
    expect(await wake(BAKERY)).toEqual({ status: 200, body: { status: "woken", stick: sticks.baker } });
    const r = await handIn("baker", { wake: "WAKE-1", ...LETTER });
    expect(r, JSON.stringify(r.body)).toMatchObject({ status: 200, body: { result: { handed_in: true } } });
    const open = (await chat("zodwa", "baker")).flatMap((m) => m.blocks.filter((b) => b.kind === "ask" && b.status === "pending"));
    expect(open.map((b) => b.text)).toEqual(["R500.00 is still unpaid. Send this letter?"]);
    await press("zodwa", "baker", "allow");
    expect(asked.at(-1)).toMatchObject({ site: BAKERY, stick: sticks.baker, person: "zodwa@bakery.co", cmd: "api.wakes.answer", payload: { wake: "WAKE-1", yes: 1 } });
  }, 120_000);
});
