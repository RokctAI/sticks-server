import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { boardsPass } from "./boards.js";
import { ensureTemplateWork, helloOfTemplate, memberInstructions, teamHereText, WEEKLY_PLAN } from "./business-template.js";
import { COMPANY_PLAN_PATH, companyOfferText, startBlock, startPlanDocument, startTemplates } from "./company-templates.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { MAX_INSTRUCTIONS } from "./first-boot.js";
import { firstHelloPass } from "./first-hello.js";
import { BRIEF_NAME, ensureMorningBrief, leadSticks } from "./lead-stick.js";
import { ensureMarketWatchRoutines, MARKET_WATCH_ROUTINE } from "./market-watch.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import type { NodeEnv } from "./serve.js";
import { roleForTitle } from "./stick-training.js";
import { ensureWeeklyReview, REVIEW_NAME } from "./weekly-review.js";

// A business that starts from a template (Ray 2027-01-02, agent queue items 1314 and 1329), on a real Postgres and through
// the engine's own calls: picked before the sign-up or by the owner in the app, made once, and nobody else's to pick.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1329";
const AUTH_SECRET = "auth-secret-for-tests-" + "1329-1329-1329";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const BLOG = startTemplates().find((t) => t.id === "blog")!;
const START = ["Adverts", "Chief of staff", "Fact checker", "News writer", "Web editor"];

type Stick = { id: string; name: string; description: string; instructions: string; userId: string; spaceId: string; parentBotId: string | null; computerId: string | null };

describe("a business that starts from a template", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let nonce = 0;

  const register = async (tenant: string, more: Record<string, unknown> = {}, secret = ENGINE_SECRET) =>
    handles.app.request("/internal/tenants", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ tenant, site: `${tenant}.usesticks.com`, company: tenant, public_key: publicRaw, ...more }),
    });

  const signIn = async (tenant: string, user = `owner@${tenant}.co`, role = "Sticks Owner") => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant, user, role, exp: now + 300 }, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: `${tenant}.usesticks.com` }, nowSeconds: now, nonce: `n${(nonce += 1)}`,
    });
    const front = pulsarFront(handles.app, { query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: {} });
    const res = await front.fetch(
      new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization: `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}` } }),
      {} as NodeEnv,
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  };

  const sticks = async (tenant: string) =>
    (await handles.sql(
      `SELECT b.* FROM bots b JOIN sticks_tenants t ON t.space_id = b."spaceId" WHERE t.tenant = $1 AND b."archivedAt" IS NULL ORDER BY b."createdAt", b.id`,
      [tenant],
    )) as Stick[];
  const title = (b: Stick) => b.description.split("\n")[0]!;
  const titles = async (tenant: string) => (await sticks(tenant)).map(title).sort();
  const chiefOf = async (tenant: string) => (await sticks(tenant)).find((b) => title(b) === "Chief of staff")!;
  const work = async (tenant: string) =>
    (await handles.sql(
      `SELECT r.name, r.active, r.prompt FROM routines r JOIN sticks_tenants t ON t.space_id = r."spaceId" WHERE t.tenant = $1 ORDER BY r.name`,
      [tenant],
    )) as Array<{ name: string; active: boolean; prompt: string }>;
  const choice = async (token: string | undefined, body?: unknown) => {
    const res = await handles.app.request("/internal/business-template", {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), origin: ORIGIN, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const wake = async () => undefined;
  const regular = async () => {
    await ensureMorningBrief(handles.sql, "UTC", wake);
    await ensureWeeklyReview(handles.sql, "UTC", wake);
    await ensureMarketWatchRoutines(handles.sql, await leadSticks(handles.sql), "UTC", wake);
    await ensureTemplateWork(handles.sql, "UTC", wake);
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-template-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    await writeFile(join(secrets, "auth_secret"), AUTH_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-template-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("opens with the team of the template that was picked before the sign-up, once", async () => {
    expect((await register("musina", { business_template: "blog" }, "not-the-secret")).status).toBe(401);
    expect((await register("musina", { business_template: "blog" })).status).toBe(200);
    await Promise.all([signIn("musina"), signIn("musina")]);
    await signIn("musina");
    const team = await sticks("musina");
    expect(team.map(title).sort()).toEqual(START);
    const chief = await chiefOf("musina");
    for (const b of team.filter((x) => x.id !== chief.id)) {
      expect(b).toMatchObject({ parentBotId: chief.id, userId: "musina/owner@musina.co" });
      expect(b.computerId).toBeTruthy();
      expect(b.instructions).toContain(BLOG.ready.work[title(b)]!);
    }
    expect(new Set(team.map((b) => b.name)).size).toBe(5);
    // The chief knows the plan, and offers no other ready-made team.
    expect(chief.instructions).toContain(BLOG.ready.questions[0]!);
    expect(chief.instructions).not.toContain(companyOfferText());
    const [plan] = (await handles.sql(`SELECT content FROM memory_documents WHERE "botId" = $1 AND path = $2`, [chief.id, COMPANY_PLAN_PATH])) as Array<{ content: string }>;
    expect(plan!.content).toContain("Week 1:");

    // The hub says it again at every start, and a Stick that the owner takes off stays off.
    await handles.sql(`UPDATE bots SET "archivedAt" = now() WHERE id = $1`, [team.find((b) => title(b) === "Adverts")!.id]);
    expect((await register("musina", { business_template: "blog" })).status).toBe(200);
    await signIn("musina");
    expect(await titles("musina")).toEqual(START.filter((t) => t !== "Adverts"));
  });

  it("never stops a sign-up over a name it doesn't know: that business opens as any other", async () => {
    for (const [tenant, picked] of [["acme", undefined], ["globex", "no-such"], ["initech", "newsletter"], ["umbrella", { id: "blog" }]] as const) {
      expect((await register(tenant, picked === undefined ? {} : { business_template: picked })).status).toBe(200);
      await signIn(tenant);
      expect(await titles(tenant), tenant).toEqual(["Chief of staff"]);
    }
    expect((await chiefOf("acme")).instructions).toContain(companyOfferText());
  });

  it("finishes a team whose making was cut off", async () => {
    await register("stark", { business_template: "blog" });
    await signIn("stark");
    const web = (await sticks("stark")).find((b) => title(b) === "Web editor")!;
    await handles.sql(`UPDATE sticks_business_template SET ready_at = NULL WHERE space_id = $1`, [web.spaceId]);
    await handles.sql(`DELETE FROM bots WHERE id = $1`, [web.id]);
    await signIn("stark");
    expect(await titles("stark")).toEqual(START);
    const said = (await chiefOf("stark")).instructions;
    expect(said.split(BLOG.ready.questions[0]!).length).toBe(2); // once, not twice
  });

  it("plans on Mondays in place of what every other chief is given", async () => {
    await regular();
    await regular();
    expect((await work("musina")).map((w) => w.name)).toEqual([WEEKLY_PLAN]);
    expect((await work("musina"))[0]!.prompt).toBe(BLOG.ready.weeklyPlan);
    expect((await work("acme")).map((w) => w.name)).toEqual([MARKET_WATCH_ROUTINE, BRIEF_NAME, REVIEW_NAME].sort());
    // Its advisory board sits when it is called, not every week; the other business's does.
    const leads = (await leadSticks(handles.sql)).filter((l) => l.userId.startsWith("musina/") || l.userId.startsWith("acme/"));
    const opened = new Set<string>();
    await boardsPass({
      query: handles.sql, readNote: async () => "", leads: async () => leads, isOperator: async () => false, startStick: async () => undefined,
      postNote: async () => undefined, onboarding: async () => "done", business: async () => true, timezone: async () => "UTC",
    } as never, new Date("2027-01-04T07:00:00Z"));
    for (const r of (await handles.sql(`SELECT space_id FROM sticks_board_sittings WHERE board = 'advisory'`)) as Array<{ space_id: string }>) opened.add(r.space_id);
    const [acme, musina] = [await chiefOf("acme"), await chiefOf("musina")];
    expect([opened.has(acme.spaceId), opened.has(musina.spaceId)]).toEqual([true, false]);
  });

  it("says in its hello that the team is there, and asks the template's first question", async () => {
    const said: Array<[string, string]> = [];
    await firstHelloPass({
      query: handles.sql, state: async () => ({ done: false, ready: 0, personal: false }), businessName: async () => "Musina News",
      postNote: async (stick, text) => void said.push([stick.id, text]), accounts: async () => undefined,
    });
    const hello = (id: string) => said.find(([to]) => to === id)![1];
    expect(hello((await chiefOf("musina")).id)).toContain(helloOfTemplate(BLOG));
    expect(hello((await chiefOf("acme")).id)).not.toContain("blog");
  });

  it("lets the owner pick in the app, once, and nobody else", async () => {
    const owner = await signIn("acme");
    expect((await choice(owner)).body).toMatchObject({ chosen: null, ready: false, templates: [{ id: "blog", sticks: 9, start: 5, credits: { each: 20 } }] });
    expect((await choice(undefined)).status).toBe(401);
    expect((await choice(undefined, { template: "blog" })).status).toBe(401);
    const admin = await signIn("acme", "admin@acme.co", "Sticks Admin");
    expect((await choice(admin)).status).toBe(403);
    expect((await choice(admin, { template: "blog" })).status).toBe(403);
    for (const wrong of ["no-such", "newsletter", 7, null]) expect((await choice(owner, { template: wrong })).status).toBe(400);

    // "I have a business" keeps everything as it is, and may still be changed.
    expect((await choice(owner, { template: "" })).body).toMatchObject({ chosen: "", ready: false });
    expect(await titles("acme")).toEqual(["Chief of staff", "Market watch"]);

    // Another business's owner picks for their own only.
    const other = await signIn("globex");
    expect((await choice(other, { template: "blog" })).body).toMatchObject({ chosen: "blog", ready: true });
    expect((await choice(owner)).body).toMatchObject({ chosen: "", ready: false });
    expect(await titles("acme")).toEqual(["Chief of staff", "Market watch"]);

    expect((await choice(owner, { template: "blog" })).body).toMatchObject({ chosen: "blog", ready: true });
    expect(await titles("acme")).toEqual([...START, "Market watch"].sort());
    // What the chief was given before rests, and the weekly plan comes in its place.
    await regular();
    expect((await work("acme")).filter((w) => w.active).map((w) => w.name)).toEqual([WEEKLY_PLAN]);
    // The chief tells them, since its hello was said before.
    const chief = (await chiefOf("acme")).id;
    const told = await asSystem(handles.prisma).message.findMany({ where: { thread: { botId: chief }, role: "bot" }, select: { blocks: true } });
    expect(told.filter((m) => JSON.stringify(m.blocks).includes(teamHereText(BLOG).slice(0, 30)))).toHaveLength(1);
    for (const again of ["blog", ""]) expect((await choice(owner, { template: again })).status).toBe(409);
  });

  it("is whole: known jobs, room for its words, and no word that Sticks don't use", () => {
    for (const t of startTemplates()) {
      const block = startBlock(t);
      expect(block.length).toBeLessThan(MAX_INSTRUCTIONS / 4);
      for (const seat of t.team.slice(1)) expect(roleForTitle(seat.title), seat.title).toBe(seat.role);
      const words = [block, startPlanDocument(t), t.ready.weeklyPlan, teamHereText(t), helloOfTemplate(t), ...Object.keys(t.ready.work).map((w) => memberInstructions(t, w))];
      for (const text of words) expect(text.replaceAll("never a bot", "")).not.toMatch(/\bbots?\b|rokct|rakazo/i);
      expect(teamHereText(t).length).toBeLessThanOrEqual(220); // a chat, not a book (Ray 2026-12-29)
    }
  });
});
