import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { chiefsOnEveryday, putChiefsOnEveryday } from "./chief-model.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { exportEngineRows } from "./engine-rows.js";
import { ensureHubTeamSpace, ensureSeniorChiefOfStaff } from "./hub-team.js";
import { parseAutoTiers } from "./model-chooser.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// Every chief of staff on Everyday (Ray 2026-12-27) and a picked model that really runs (patch 0140), on a real Postgres,
// through the app's own calls and the engine's own runs, with the model gateway set as it is live. The model itself is
// scripted; which one a run was sent to is on its row. Made-up people.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1227";
const AUTH_SECRET = "auth-secret-for-tests-" + "1227-1227-1227";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const MODELS = "anthropic/claude-haiku-5-5,anthropic/claude-sonnet-5-5,anthropic/claude-opus-5-5";
const [CHEAPEST, EVERYDAY, STRONGEST] = parseAutoTiers(MODELS).map((t) => t.id) as [string, string, string];
const everyday = parseAutoTiers(MODELS)[1]!;
const SETTINGS = ["STICKS_GATEWAY_URL", "STICKS_SECRETS_DIR", "STICKS_AUTO_MODELS", "STICKS_AUTO_START"] as const;

describe("the model a Stick works on", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let gateway: Server;
  const before = SETTINGS.map((name) => [name, process.env[name]] as const);
  const tenants: Record<string, Tenant> = {};
  const people: Record<string, { id: string; bearer: string }> = {};
  let team = "";
  let ethan = "";
  let answer = "haiku";

  const signIn = async (tenant: string, user: string) => {
    const t = tenants[tenant]!;
    const id = engineUserId(t, user);
    const s = await openPulsarSession(handles.sql, { user, role: "owner", tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId: id, userPrefix: t.userPrefix, platform: t.platform,
    });
    people[tenant] = { id, bearer: s.bearer };
    return id;
  };
  const hire = async (tenant: string, name: string, description: string, parent: string | null = null) => {
    const at = { id: randomUUID(), spaceId: tenants[tenant]!.spaceId, userId: people[tenant]!.id };
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "parentBotId", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, '', '#A97EFE', $6, now(), now())`,
      [at.id, at.spaceId, at.userId, name, description, parent],
    );
    await ensureStickSetup(handles.sql, at);
    return at.id;
  };
  /** What the app does for this business's owner, in the space it has open. */
  const app = async <T>(tenant: string, procedure: string, json: unknown = {}, space = tenants[tenant]!.spaceId): Promise<T> => {
    const res = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${people[tenant]!.bearer}`, "x-rakazo-space-id": space },
      body: JSON.stringify({ json }),
    });
    const text = await res.text();
    expect(res.status, `${procedure}: ${text}`).toBe(200);
    return (JSON.parse(text) as { json: T }).json;
  };
  const pick = (tenant: string, botId: string, modelId: string | null, space?: string) =>
    app(tenant, "bots/update", { botId, modelProvider: modelId && "anthropic", modelId }, space);
  const modelOf = async (id: string) => (await prisma.bot.findUniqueOrThrow({ where: { id }, select: { modelId: true } })).modelId;
  /** The owner writes to the Stick; answers the model its run went to. */
  const ranOn = async (tenant: string, botId: string, text = "Hello there", space?: string) => {
    const since = new Date();
    await app(tenant, "threads/send", { botId, text, clientNonce: randomUUID() }, space);
    for (let i = 0; i < 80; i += 1) {
      const run = await prisma.run.findFirst({ where: { botId, createdAt: { gte: since } }, orderBy: { createdAt: "desc" } });
      if (run?.completedAt) {
        expect(run.status, run.error ?? "").toBe("completed");
        return run.modelId;
      }
      await new Promise((done) => setTimeout(done, 200));
    }
    throw new Error("the run did not finish");
  };
  const give = (where: string) => putChiefsOnEveryday(handles.sql, everyday, chiefsOnEveryday(where), {});

  beforeAll(async () => {
    gateway = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ content: [{ type: "text", text: answer }], usage: { input_tokens: 400, output_tokens: 1 } }));
      });
    });
    await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
    const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-chief-model-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    await writeFile(join(secrets, "gateway_key"), "gateway-key-for-tests");
    dataDir = await mkdtemp(join(tmpdir(), "sticks-chief-model-data-"));
    process.env.STICKS_GATEWAY_URL = gatewayUrl;
    process.env.STICKS_SECRETS_DIR = secrets;
    process.env.STICKS_AUTO_MODELS = MODELS;
    delete process.env.STICKS_AUTO_START;
    handles = await startEngine({
      // Off here, so that each test gives the model itself.
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_SHARED_ENGINE: "1", STICKS_GATEWAY_URL: gatewayUrl, STICKS_AUTO_MODELS: MODELS, STICKS_CHIEFS_ON_EVERYDAY: "off" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    for (const tenant of ["hub", "acme", "globex"]) {
      tenants[tenant] = await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: PUBLIC_KEY });
      await signIn(tenant, tenant === "hub" ? "Administrator" : `owner@${tenant}.co`);
    }
    team = await ensureHubTeamSpace(handles.sql, tenants.hub!.orgId, people.hub!.id);
    ethan = (await ensureSeniorChiefOfStaff(handles.sql, team, people.hub!.id)).id;
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => gateway.close(done));
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("a model picked for a Stick runs its next answer: the hub's senior chief of staff and a business's own Stick", async () => {
    const sam = await hire("acme", "Sam", "Bookkeeper");
    for (const model of [STRONGEST, CHEAPEST]) {
      await pick("hub", ethan, model, team);
      expect(await ranOn("hub", ethan, undefined, team)).toBe(model);
      await pick("acme", sam, model);
      expect(await ranOn("acme", sam)).toBe(model);
    }
    await pick("hub", ethan, null, team);
  }, 60_000);

  it("in the hub alone at first: its senior chief of staff and the one of Sticks Platforms, no business and no other Stick", async () => {
    const [mandy, dev] = [await hire("hub", "Mandy", "Chief of Staff"), await hire("hub", "Lerato", "Reliability engineer")];
    const acme = await hire("acme", "Naledi", "Chief of Staff · Cashier");
    expect((await give("hub")).sort()).toEqual([ethan, mandy].sort());
    expect([await modelOf(ethan), await modelOf(mandy), await modelOf(dev), await modelOf(acme)]).toEqual([EVERYDAY, EVERYDAY, null, null]);
    expect(await ranOn("hub", ethan, undefined, team)).toBe(EVERYDAY);
    expect(await give("hub")).toEqual([]);
  }, 60_000);

  it("what a person picks afterwards stays, Auto too", async () => {
    await pick("hub", ethan, null, team);
    expect(await give("all")).not.toContain(ethan);
    expect(await modelOf(ethan)).toBeNull();
    await pick("hub", ethan, STRONGEST, team);
    await give("all");
    expect(await modelOf(ethan)).toBe(STRONGEST);
  });

  it("in every business: the one a sign-up leaves and the one an owner hired; a pick, a connected model and other Sticks stay", async () => {
    const { stickId } = await startOnboardingSession(handles.sql, "onboarding-token-1227", AUTH_SECRET, new Date(), { tenant: "newco", site: "newco.usesticks.com", company: "newco", aiEnabled: true });
    tenants.newco = await registerTenant(handles.sql, { tenant: "newco", site: "newco.usesticks.com", company: "newco", publicKey: PUBLIC_KEY });
    const [hired, own, other] = [await hire("globex", "Lebo", "Chief of staff"), await hire("globex", "Zodwa", "Chief of Staff"), await hire("globex", "Thabo", "Sales")];
    const child = await hire("globex", "Neo", "Chief of Staff", hired);
    await pick("globex", own, STRONGEST);
    await give("all");
    expect([await modelOf(hired), await modelOf(own), await modelOf(other), await modelOf(child), await modelOf(stickId)]).toEqual([EVERYDAY, STRONGEST, null, null, null]);
    expect(await ranOn("globex", hired)).toBe(EVERYDAY);
    // The sign-up is finished: the Stick of that chat is the chief of staff now.
    await keepAsChiefOfStaff(handles.sql, stickId, true);
    expect(await give("all")).toEqual([stickId]);
    // Another picked model, then Auto: that was the owner's, so Everyday never comes back by itself.
    await pick("globex", own, null);
    expect(await give("all")).toEqual([]);

    // An owner with a model of their own connected: their chief goes on with it.
    tenants.ownkey = await registerTenant(handles.sql, { tenant: "ownkey", site: "ownkey.usesticks.com", company: "ownkey", publicKey: PUBLIC_KEY });
    const userId = await signIn("ownkey", "zola@own.co");
    const secret = randomUUID();
    await prisma.secret.create({ data: { id: secret, userId, spaceId: null, kind: "model", ciphertext: "sealed" } as never });
    await prisma.userModelCredential.create({ data: { id: randomUUID(), userId, provider: "openai", label: "Mine", secretId: secret } as never });
    const theirs = await hire("ownkey", "Ayanda", "Chief of Staff");
    expect(await give("all")).toEqual([]);
    expect(await modelOf(theirs)).toBeNull();
  }, 60_000);

  it("is noted once when two looks run together, and the note moves with its business", async () => {
    tenants.twice = await registerTenant(handles.sql, { tenant: "twice", site: "twice.usesticks.com", company: "twice", publicKey: PUBLIC_KEY });
    await signIn("twice", "gugu@twice.co");
    const id = await hire("twice", "Lindiwe", "Chief of Staff");
    expect((await Promise.all([1, 2, 3].map(() => give("all")))).flat()).toEqual([id]);
    const { rows } = await exportEngineRows(handles.sql, tenants.twice!.orgId, {});
    expect(rows.sticks_chief_models).toEqual([expect.objectContaining({ bot_id: id, model: `anthropic/${EVERYDAY}` })]);
  });

  it("Auto starts on the cheapest model and goes higher for a harder task; the setting goes back", async () => {
    const tumi = await hire("acme", "Tumi", "Sales");
    const HARD = "Write a proposal for the harbour tender and compare it with last year's";
    answer = "opus";
    expect(await ranOn("acme", tumi)).toBe(CHEAPEST);
    expect(await ranOn("acme", tumi, HARD)).toBe(STRONGEST);
    expect(await ranOn("hub", ethan, undefined, team)).toBe(STRONGEST);
    // Quick picked by hand is Quick, for a chief of staff too: Everyday is a start, not a rule (Ray 2026-12-27).
    const chief = await hire("acme", "Buhle", "Chief of Staff");
    expect(await give("all")).toEqual([chief]);
    await pick("acme", chief, CHEAPEST);
    expect(await ranOn("acme", chief, `${HARD}, with a table`)).toBe(CHEAPEST);
    // The way back: Anthropic's own default, and nobody asks which model fits.
    process.env.STICKS_AUTO_START = "off";
    try {
      expect([await ranOn("acme", tumi), await ranOn("acme", tumi, `${HARD}, step by step`)]).toEqual([EVERYDAY, EVERYDAY]);
    } finally {
      delete process.env.STICKS_AUTO_START;
    }
  }, 90_000);

  it("the default picked under Account, Models is read back, runs the Sticks on Auto, and counts for that business alone", async () => {
    const shown = async (tenant: string, space?: string) => {
      const me = await app<{ defaultProvider: string; defaultModel: string }>(tenant, "me", {}, space);
      return `${me.defaultProvider}/${me.defaultModel}`;
    };
    const setDefault = (tenant: string, modelId: string) => app(tenant, "models/setDefault", { provider: "anthropic", modelId });
    const [palesa, picked] = [await hire("acme", "Palesa", "Sales"), await hire("acme", "Kagiso", "Sales")];
    const elsewhere = await hire("globex", "Sipho", "Sales");
    await pick("acme", picked, CHEAPEST);
    expect(await shown("acme")).toBe(`anthropic/${CHEAPEST}`);
    for (const model of [EVERYDAY, STRONGEST]) {
      await setDefault("acme", model);
      expect(await shown("acme")).toBe(`anthropic/${model}`);
      expect(await ranOn("acme", palesa)).toBe(model);
    }
    expect(await ranOn("acme", picked)).toBe(CHEAPEST);
    expect(await shown("globex")).toBe(`anthropic/${CHEAPEST}`);
    expect(await ranOn("globex", elsewhere)).toBe(CHEAPEST);
    // In the hub it counts in Sticks Platforms and the team space alike.
    await setDefault("hub", EVERYDAY);
    expect([await shown("hub"), await shown("hub", team)]).toEqual([`anthropic/${EVERYDAY}`, `anthropic/${EVERYDAY}`]);
    // With STICKS_AUTO_START off a saved default doesn't run, and isn't shown as if it did.
    process.env.STICKS_AUTO_START = "off";
    try {
      expect(await shown("acme")).not.toBe(`anthropic/${STRONGEST}`);
    } finally {
      delete process.env.STICKS_AUTO_START;
    }
    // A default somebody picked stays on its model, Quick too (Ray 2026-12-28: "Quick should be haiku").
    const HARD = "Write a proposal for the harbour tender and compare it with last year's";
    const saved = async () => (await app<{ primary: { modelId: string } | null }>("acme", "models/role", { role: "main" })).primary?.modelId ?? null;
    answer = "opus";
    for (const model of [EVERYDAY, CHEAPEST]) {
      await setDefault("acme", model);
      expect([await saved(), await shown("acme")]).toEqual([model, `anthropic/${model}`]);
      expect(await ranOn("acme", palesa, `${HARD}, on ${model}`)).toBe(model);
    }
    // Auto: nothing picked, as for an account that never picked. Easy work on the cheapest, harder work higher.
    await app("acme", "models/setRole", { role: "main", primary: null });
    expect([await saved(), await shown("acme")]).toEqual([null, `anthropic/${CHEAPEST}`]);
    expect([await ranOn("acme", palesa), await ranOn("acme", palesa, `${HARD}, with a table`)]).toEqual([CHEAPEST, STRONGEST]);
    // One Stick's own pick stays its own.
    expect(await ranOn("acme", picked, `${HARD}, in short`)).toBe(CHEAPEST);
  }, 90_000);

  it("the setting: every business when unset, the hub alone, businesses by name, nowhere", async () => {
    tenants.juvo = await registerTenant(handles.sql, { tenant: "juvo", site: "juvo.usesticks.com", company: "Juvo", publicKey: PUBLIC_KEY });
    await signIn("juvo", "thabo@juvo.co");
    const id = await hire("juvo", "Zanele", "Chief of Staff");
    for (const nobody of ["off", "off,juvo", "hub", "juvoo"]) expect(await give(nobody)).not.toContain(id);
    expect(await modelOf(id)).toBeNull();
    expect(await give("hub, Juvo")).toEqual([id]);
    for (const unset of [undefined, "", " "]) expect(chiefsOnEveryday(unset)).toEqual({ all: true, hub: true, tenants: [] });
  });
});
