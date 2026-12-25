import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { sessionTokenFrom } from "./pulsar-session.js";
import {
  ACCESS_ACTIONS, ACCESS_TASK, type AccessDeps, accessPass, allowAtHire, answerAccessCard, ASK_AGAIN_MS, CARD_AFTER_MS, CHIEF, JOBS, mayOpen, refusals,
  startAccessApproval, waitsForOwner,
} from "./record-access.js";
import type { NodeEnv } from "./serve.js";
import { ensureStickAccounts } from "./stick-account-ensure.js";
import { ensureStickSetup } from "./stick-setup.js";
import { tenderAskStore } from "./tender-ask-store.js";
import { registerTenant } from "./tenants.js";

// Queue item 332 on a real Postgres: a new Stick opens no business records until the owner of its own business says
// yes, however it was hired, and one hired before is left as it was. First the engine with the approval off and the
// module driven by hand; then the engine with it on, through its own routes, minute pass and answer path. A stand-in
// plays each business's Pulsar and, like the real one, opens nothing without its own owner's name.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0332";
const AUTH_SECRET = "auth-secret-for-tests-" + "0332-0332-0332";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const ACME = "acme.usesticks.com";
const GLOBEX = "globex.usesticks.com";
const OWNERS: Record<string, string> = { [ACME]: "thabo@acme.co", [GLOBEX]: "gugu@globex.co" };

type Person = { bearer: string; userId: string };

describe("the owner's yes to what a new Stick opens, on a real database (queue item 332)", () => {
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
  /** What the stand-in Pulsar holds: accounts by "site stick", and the record calls that reached it. */
  const accounts: Record<string, { waiting: boolean; access?: Record<string, string>; by?: string | null }> = {};
  const records: Array<{ site: string; path: string; token: string }> = [];
  const owners = { ...OWNERS };

  const start = async (approval: boolean) => {
    handles = await startEngine({
      env: {
        STICKS_DATABASE_URL: databaseUrl, STICKS_ENGINE_URL: "https://engine.example", STICKS_PULSAR_URL: pulsarUrl,
        ...(approval ? { STICKS_ACCESS_APPROVAL: "1" } : {}),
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
  /** A Stick made by another Stick with spawn_bot: a row with its maker as parent, and its chat. */
  const hiredBy = async (parent: string, name: string, description: string) => {
    const id = randomUUID();
    const now = new Date();
    const [bot] = (await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "parentBotId", "createdAt", "updatedAt")
       SELECT $1, "spaceId", "userId", $2, $3, $4, color, id, $5, $5 FROM bots WHERE id = $6 RETURNING "spaceId", "userId"`,
      [id, name, description, `You are ${name}.`, now, sticks[parent]],
    )) as Array<{ spaceId: string; userId: string }>;
    await ensureStickSetup(handles.sql, { id, ...bot! }, now, { SANDBOX_PROVIDER: "fake" });
    sticks[name] = id;
  };
  const deps = (): AccessDeps => {
    const store = tenderAskStore({ prisma: handles.prisma, realtime: { publish: async () => {} } as never, enqueue: async () => {} });
    const sys = <T>(fn: () => Promise<T>) => runAsSystem("test", fn);
    return {
      query: handles.sql,
      secret: ENGINE_SECRET,
      allowed: async () => () => true,
      postAsk: (stick, text, detail) => sys(() => store.postAsk(stick, text, detail, undefined, { actions: ACCESS_ACTIONS, task: ACCESS_TASK, json: true })),
      postNote: (stick, text) => sys(() => store.postNote(stick, text)),
      closeAsk: (a) => sys(() => store.closeAsk(a)),
    };
  };
  const soon = (ms = 0) => new Date(Date.now() + CARD_AFTER_MS + 5_000 + ms);
  type Card = { bot_id: string; space: string; run_id: string; message_id: string; asked: Record<string, string> };
  const cardOf = async (name: string) =>
    ((await handles.sql(
      `SELECT a.bot_id, b."spaceId" AS space, a.run_id, a.message_id, a.asked FROM sticks_record_access a JOIN bots b ON b.id = a.bot_id
        WHERE a.bot_id = $1 AND a.message_id IS NOT NULL`,
      [sticks[name]],
    )) as Card[])[0];
  const answer = async (name: string, who: string, action: string, now = new Date()) => {
    const card = (await cardOf(name))!;
    return answerAccessCard(deps(), { spaceId: card.space, runId: card.run_id, messageId: card.message_id, answeredByUserId: people[who]!.userId, answer: action }, now);
  };
  const asks = (name: string, doctype: string, op = "find", now = new Date()) => mayOpen(handles.sql, sticks[name]!, doctype, op, now);
  /** One record call as the Stick's own tool makes it. */
  const find = (name: string, area: string, doctype: string) =>
    handles.app.request(`/internal/pulsar/${area}/find?doctype=${encodeURIComponent(doctype)}`, {
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "x-sticks-stick": sticks[name]! },
    });

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { stick?: string; waiting?: boolean; access?: Record<string, string>; approved_by?: string | null };
        const site = String(req.headers["x-sticks-site"] ?? req.headers.host);
        const key = `${site} ${body.stick}`;
        let out: unknown = { ok: false, reason: "not_found" };
        if (req.url === "/sticks/account") {
          accounts[key] = { waiting: body.waiting === true };
          out = { ok: true, user: `${body.stick}@sticks.local`, token: `stk_${body.stick}` };
        } else if (req.url === "/sticks/access" && accounts[key]) {
          const opens = Object.keys(body.access ?? {}).length > 0;
          if (opens && body.approved_by !== owners[site]) out = { ok: false, reason: "Only the owner of this business can open its records to a Stick" };
          else {
            Object.assign(accounts[key]!, { access: body.access, by: body.approved_by });
            out = { ok: true, access: body.access };
          }
        } else if (req.url?.startsWith("/api/resource/")) {
          records.push({ site, path: decodeURIComponent(req.url.split("?")[0]!), token: String(req.headers.authorization) });
          out = { data: [] };
        }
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
    secrets = await mkdtemp(join(tmpdir(), "sticks-access-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-access-data-"));
    await start(false);
    for (const [tenant, site] of [["acme", ACME], ["globex", GLOBEX]] as const) {
      await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: publicRaw });
      await setTenantPulsar(handles.sql, tenant, pulsarUrl);
    }
    people.thabo = await signIn("acme", "thabo@acme.co", "Sticks Owner");
    people.pat = await signIn("acme", "pat@acme.co", "Sticks Admin");
    people.gugu = await signIn("globex", "gugu@globex.co", "Sticks Owner");
  }, 900_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("changes nothing while the approval is off", async () => {
    await hireInApp("thabo", "earlier", "Bookkeeper");
    await hireInApp("thabo", "earlier keeper", "Beekeeper");
    await ensureStickAccounts(handles.sql, ENGINE_SECRET);
    expect(accounts[`${ACME} ${sticks.earlier}`]).toEqual({ waiting: false });
    expect((await find("earlier", "accounts", "Sales Invoice")).status).toBe(200);
    expect((await as("thabo", "/internal/record-access?job=Bookkeeper")).status).toBe(404);
    expect((await as("thabo", "/internal/record-access/allow", { bot: sticks.earlier, access: { invoices: "change" } })).status).toBe(404);
  }, 120_000);

  it("a Stick made after the approval is switched on gets an account with nothing open; an earlier one keeps its own", async () => {
    await new Promise((done) => setTimeout(done, 20));
    await startAccessApproval(handles.sql);
    // A second start keeps the first one's time.
    await startAccessApproval(handles.sql, new Date(Date.now() + 86_400_000));

    // Globex: signed up with the hub, whose first Stick stays on as chief of staff; it makes HR, and HR hires the rest.
    const onboarding = await startOnboardingSession(handles.sql, "onboarding-token-globex-0332", AUTH_SECRET, new Date(), { tenant: "globex", site: GLOBEX, company: "globex", aiEnabled: true });
    sticks.chief = onboarding.stickId;
    // While it runs the sign-up conversation it has the platform's own set-up.
    expect(await waitsForOwner(handles.sql, sticks.chief)).toBe(false);
    await keepAsChiefOfStaff(handles.sql, onboarding.stickId, true);
    await hiredBy("chief", "hr", "HR\nHires the team (He/him)");
    await hiredBy("hr", "bookkeeper", "Bookkeeper\nCaptures invoices and payments (She/her)");
    await hiredBy("hr", "beekeeper", "Beekeeper\nLooks after the hives (He/him)");
    await ensureStickAccounts(handles.sql, ENGINE_SECRET, undefined, undefined, (s) => waitsForOwner(handles.sql, s));
    for (const name of ["chief", "hr", "bookkeeper", "beekeeper"]) {
      expect(accounts[`${GLOBEX} ${sticks[name]}`], name).toEqual({ waiting: true });
      expect(await waitsForOwner(handles.sql, sticks[name]!), name).toBe(true);
    }
    expect(await waitsForOwner(handles.sql, sticks.earlier!)).toBe(false);
    expect(await asks("earlier", "Employee", "create")).toEqual({ ok: true });
  }, 120_000);

  it("until the yes it opens nothing but the plan, and hears why", async () => {
    expect(await asks("bookkeeper", "Sales Invoice")).toEqual({ ok: false, message: refusals.waiting("invoices") });
    expect(await asks("bookkeeper", "Employee")).toEqual({ ok: false, message: refusals.notYourJob("staff") });
    expect(await asks("bookkeeper", "Customer", "update")).toEqual({ ok: false, message: refusals.notYourJob("customers") });
    expect(await asks("bookkeeper", "Plan On A Page")).toEqual({ ok: true });
  });

  it("asks once per Stick, on a card in its own chat, for what its job needs; a job we do not know asks for nothing", async () => {
    const first = await accessPass(deps(), soon());
    // The one hired earlier is asked about too (item 432), but for a job we do not know it is left alone.
    expect(first.asked.sort()).toEqual([sticks.chief, sticks.hr, sticks.bookkeeper, sticks.earlier].sort());
    expect(await cardOf("earlier keeper")).toBeUndefined();
    expect((await accessPass(deps(), soon())).asked).toEqual([]);
    expect((await cardOf("chief"))!.asked).toEqual(CHIEF);
    expect((await cardOf("hr"))!.asked).toEqual(JOBS["HR User"]);
    expect((await cardOf("bookkeeper"))!.asked).toEqual(JOBS["Accounts User"]);
    expect(await cardOf("beekeeper")).toBeUndefined();
    // Pulsar was told that nothing is open before anything was asked.
    expect(accounts[`${GLOBEX} ${sticks.bookkeeper}`]!.access).toEqual({});
    const chats = await handles.sql(`SELECT t."botId" AS stick FROM messages m JOIN threads t ON t.id = m."threadId" WHERE m.id = $1`, [(await cardOf("bookkeeper"))!.message_id]);
    expect(chats).toEqual([{ stick: sticks.bookkeeper }]);
  }, 60_000);

  it("only the owner of that business opens it, once, and only what was asked", async () => {
    // Another business's owner, on this card.
    expect(await answer("bookkeeper", "thabo", "open_records")).toBe(true);
    expect(await cardOf("bookkeeper")).toBeDefined();
    expect((await asks("bookkeeper", "Sales Invoice")).ok).toBe(false);

    const card = (await cardOf("bookkeeper"))!;
    expect(await answer("bookkeeper", "gugu", "open_records")).toBe(true);
    expect(accounts[`${GLOBEX} ${sticks.bookkeeper}`]).toMatchObject({ access: JOBS["Accounts User"], by: "gugu@globex.co" });
    expect(await cardOf("bookkeeper")).toBeUndefined();
    expect(await asks("bookkeeper", "Sales Invoice", "submit")).toEqual({ ok: true });
    expect(await asks("bookkeeper", "Customer")).toEqual({ ok: true });
    expect((await asks("bookkeeper", "Customer", "create")).ok).toBe(false);
    expect((await asks("bookkeeper", "Employee")).ok).toBe(false);
    // The old card answered again is no longer one of ours to act on.
    expect(await answerAccessCard(deps(), { spaceId: card.space, runId: card.run_id, messageId: card.message_id, answeredByUserId: people.gugu!.userId, answer: "not_now" })).toBe(false);
    expect((await accessPass(deps(), soon())).asked).toEqual([]);
  }, 60_000);

  it("a yes Pulsar refuses opens nothing and leaves the question open", async () => {
    owners[GLOBEX] = "someone.else@globex.co";
    expect(await answer("chief", "gugu", "open_records")).toBe(true);
    expect((await asks("chief", "Project")).ok).toBe(false);
    expect((await cardOf("chief"))!.asked).toEqual(CHIEF);
    owners[GLOBEX] = OWNERS[GLOBEX]!;
    expect(await answer("chief", "gugu", "open_records")).toBe(true);
    expect(await asks("chief", "Project", "create")).toEqual({ ok: true });
    expect((await asks("chief", "Employee")).ok).toBe(false);
  }, 60_000);

  it("not now opens nothing, and is asked again only when the work needs it, a day later", async () => {
    const said = new Date();
    expect(await answer("hr", "gugu", "not_now", said)).toBe(true);
    expect(await asks("hr", "Employee", "find", said)).toEqual({ ok: false, message: refusals.declined("staff") });
    const later = new Date(said.getTime() + ASK_AGAIN_MS + 60_000);
    expect((await accessPass(deps(), later)).asked).toEqual([]);
    expect(await asks("hr", "Employee", "find", later)).toEqual({ ok: false, message: refusals.waiting("staff") });
    expect((await accessPass(deps(), later)).asked).toEqual([sticks.hr]);
  }, 60_000);

  it("a job we do not know is asked about by what its work tried to open", async () => {
    expect(await asks("beekeeper", "Item")).toEqual({ ok: false, message: refusals.waiting("stock") });
    expect((await accessPass(deps(), soon())).asked).toEqual([sticks.beekeeper]);
    expect((await cardOf("beekeeper"))!.asked).toEqual({ stock: "look" });
    await answer("beekeeper", "gugu", "open_records");
    expect(await asks("beekeeper", "Item")).toEqual({ ok: true });
    expect((await asks("beekeeper", "Item", "create")).ok).toBe(false);
    await accessPass(deps(), soon());
    expect((await cardOf("beekeeper"))!.asked).toEqual({ stock: "change" });
  }, 60_000);

  it("a new job title takes away what the new job does not need and asks for what it adds", async () => {
    await handles.sql(`UPDATE bots SET description = $2 WHERE id = $1`, [sticks.bookkeeper, "Cashier\nServes customers (She/her)"]);
    expect((await asks("bookkeeper", "Sales Invoice", "create")).ok).toBe(false);
    expect((await accessPass(deps(), soon())).asked).toEqual([sticks.bookkeeper]);
    expect(accounts[`${GLOBEX} ${sticks.bookkeeper}`]!.access).toEqual({ invoices: "look", customers: "look", sales: "look" });
    expect((await cardOf("bookkeeper"))!.asked).toEqual({ customers: "change", sales: "change", stock: "look" });
  }, 60_000);

  it("a yes while hiring covers only what the screen showed and the job needs", async () => {
    await hireInApp("gugu", "stock", "Stock Manager");
    await ensureStickAccounts(handles.sql, ENGINE_SECRET, undefined, undefined, (s) => waitsForOwner(handles.sql, s));
    expect(await allowAtHire(deps(), sticks.stock!, "gugu@globex.co", { stock: "look", staff: "change" })).toEqual({ stock: "look" });
    expect(accounts[`${GLOBEX} ${sticks.stock}`]!.access).toEqual({ stock: "look" });
    expect(await allowAtHire(deps(), sticks.earlier!, "thabo@acme.co", { invoices: "change" })).toBeUndefined();
    expect(accounts[`${ACME} ${sticks.earlier}`]!.access).toBeUndefined();
  }, 60_000);

  it("one hired earlier keeps what it opens today until its owner says yes, and after a not now (queue item 432)", async () => {
    const card = (await cardOf("earlier"))!;
    expect(card.asked).toEqual(JOBS["Accounts User"]);
    const held = () => accounts[`${ACME} ${sticks.earlier}`]!.access;
    // Pulsar heard nothing about it, so nothing was taken away, and the engine refuses it nothing.
    expect(held()).toBeUndefined();
    expect(await asks("earlier", "Customer", "update")).toEqual({ ok: true });

    const said = new Date();
    const later = new Date(said.getTime() + ASK_AGAIN_MS + 60_000);
    expect(await answer("earlier", "thabo", "not_now", said)).toBe(true);
    expect(held()).toBeUndefined();
    expect(await asks("earlier", "Customer", "update", said)).toEqual({ ok: true });
    // Asked again only when its job needs what it can't open today, a day later at the soonest.
    await asks("earlier", "Purchase Invoice", "find", said);
    await asks("earlier", "Sales Invoice", "find", later);
    await asks("earlier", "Employee", "find", later);
    // Others may be due in the same pass: the Stock Manager above still lacks what its job needs.
    expect((await accessPass(deps(), later)).asked).not.toContain(sticks.earlier);
    await asks("earlier", "Purchase Invoice", "find", later);
    expect((await accessPass(deps(), later)).asked).toEqual([sticks.earlier]);

    expect(await answer("earlier", "gugu", "open_records")).toBe(true);
    expect(held()).toBeUndefined();
    expect(await answer("earlier", "thabo", "open_records")).toBe(true);
    expect(accounts[`${ACME} ${sticks.earlier}`]).toMatchObject({ access: JOBS["Accounts User"], by: "thabo@acme.co" });
    expect(await asks("earlier", "Purchase Invoice")).toEqual({ ok: true });
    expect((await asks("earlier", "Employee")).ok).toBe(false);
    expect(accounts[`${ACME} ${sticks["earlier keeper"]}`]!.access).toBeUndefined();
    expect(await asks("earlier keeper", "Customer", "update")).toEqual({ ok: true });
  }, 60_000);

  describe("with the approval switched on in the engine", () => {
    beforeAll(async () => {
      await handles.stop();
      // One process holds one engine live: the stopped one's answer hooks still ask its closed database.
      askAnswerHooks.length = 0;
      await start(true);
    }, 600_000);

    it("the setup screen sees what a job opens, and whether this person may say yes", async () => {
      expect((await as(undefined, "/internal/record-access?job=Cashier")).status).toBe(401);
      const list = async (who: string, job: string) => (await as(who, `/internal/record-access?job=${encodeURIComponent(job)}`)).json();
      expect(await list("thabo", "Bookkeeper")).toEqual({
        owner: true,
        access: [{ group: "customers", level: "look" }, { group: "sales", level: "look" }, { group: "invoices", level: "change" }],
      });
      expect(await list("pat", "Bookkeeper")).toMatchObject({ owner: false });
      expect(await list("thabo", "Beekeeper")).toEqual({ owner: true, access: [] });
    });

    it("the owner's yes on that screen opens it with no card; nobody else's does", async () => {
      await hireInApp("thabo", "cashier", "Cashier");
      const allow = (who: string | undefined) => as(who, "/internal/record-access/allow", { bot: sticks.cashier, access: JOBS["Sales User"] });
      expect((await allow(undefined)).status).toBe(401);
      expect((await allow("pat")).status).toBe(403);
      expect((await allow("gugu")).status).toBe(404);
      const ok = await allow("thabo");
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { access: unknown[] }).access).toHaveLength(4);
    });

    it("a Stick an admin hired waits: refused, asked in its chat, and opened by the owner's tap there", async () => {
      await hireInApp("pat", "clerk", "Bookkeeper");
      // The card waits a minute for a yes on the setup screen; made a little earlier here.
      await handles.sql(`UPDATE sticks_record_access_start SET since = since - interval '1 hour'`);
      await handles.sql(`UPDATE bots SET "createdAt" = "createdAt" - interval '2 hours' WHERE id IN ($1, $2)`, [sticks.earlier, sticks["earlier keeper"]]);
      await handles.sql(`UPDATE bots SET "createdAt" = "createdAt" - interval '5 minutes' WHERE id = $1`, [sticks.clerk]);
      let card: Card | undefined;
      for (let i = 0; i < 150 && !(card = await cardOf("clerk")); i++) await new Promise((done) => setTimeout(done, 1_000));
      expect(card?.asked).toEqual(JOBS["Accounts User"]);
      expect(accounts[`${ACME} ${sticks.clerk}`]).toMatchObject({ waiting: true, access: {} });
      // The pass gave the cashier its account and the rights the owner already said yes to, and asked nothing.
      expect(accounts[`${ACME} ${sticks.cashier}`]).toMatchObject({ access: JOBS["Sales User"], by: "thabo@acme.co" });
      expect(await cardOf("cashier")).toBeUndefined();

      const seen = records.length;
      const refused = await find("clerk", "accounts", "Sales Invoice");
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error: string }).error).toBe(refusals.waiting("invoices"));
      expect(records.length).toBe(seen);
      expect((await find("earlier", "accounts", "Sales Invoice")).status).toBe(200);

      const page = await rpc<{ messages: Array<{ id: string; blocks: Array<Record<string, unknown>> }> }>("thabo", "threads/messages", { botId: sticks.clerk });
      const block = page.messages.find((m) => m.id === card!.message_id)!.blocks[0]!;
      expect(block).toMatchObject({ kind: "ask", detailFormat: "code", status: "pending", actions: ACCESS_ACTIONS });
      expect(JSON.parse(String(block.detail))).toMatchObject({ record_access: { name: "clerk", job: "Bookkeeper" } });

      const tap = (who: string) => rpc(who, "threads/answer", { botId: sticks.clerk, runId: card!.run_id, messageId: card!.message_id, answer: "open_records" });
      await tap("pat").catch(() => undefined);
      expect((await find("clerk", "accounts", "Sales Invoice")).status).toBe(403);
      await tap("gugu").catch(() => undefined);
      expect((await find("clerk", "accounts", "Sales Invoice")).status).toBe(403);
      await tap("thabo");
      expect(accounts[`${ACME} ${sticks.clerk}`]).toMatchObject({ access: JOBS["Accounts User"], by: "thabo@acme.co" });
      expect((await find("clerk", "accounts", "Sales Invoice")).status).toBe(200);
      expect(records.at(-1)).toMatchObject({ site: ACME, path: "/api/resource/Sales Invoice" });
      expect((await find("clerk", "hr", "Employee")).status).toBe(403);
    }, 300_000);
  });
});
