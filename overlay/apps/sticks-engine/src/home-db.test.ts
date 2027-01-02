import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import type { Asks } from "./asks.js";
import { homeView } from "./home.js";
import { openOffers } from "./instruction-offers.js";
import { openRoutineOffers } from "./routine-offers.js";
import { CREDIT_RUNS_STICK_SQL, CREDIT_RUNS_TABLE_SQL } from "./pulsar-credits.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import type { NodeEnv } from "./serve.js";
import { registerTenant } from "./tenants.js";
import type { AnswerCard } from "./waiting.js";
import { noteMail } from "./own-times.js";
import type { PhoneNotes } from "./phone-notes.js";

// Agent queue item 480, on a real Postgres: what the website's home reads. A question reaches only the person it was
// asked of, a business's credits only its owner and admins, and every business's credits only the platform's owner.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0480";
const AUTH_SECRET = "auth-secret-for-tests-" + "0480-0480-0480";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const NOW = new Date();

describe("the website's home (agent queue item 480)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let nonce = 0;

  /** Signs in with the token Pulsar signs, and gives back the bearer the website then sends. */
  const signIn = async (tenant: string, site: string, user: string, role: string) => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant, user, role, exp: now + 300 }, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: site }, nowSeconds: now, nonce: `h${(nonce += 1)}`,
    });
    const front = pulsarFront(handles.app, { query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: {} });
    const authorization = `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    const res = await front.fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization } }), {} as NodeEnv);
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  };
  const home = async (bearer: string, query = "") => {
    const res = await handles.app.request(`/internal/home${query}`, { headers: { authorization: `Bearer ${bearer}` } });
    expect(res.status).toBe(200);
    return (await res.json()) as Awaited<ReturnType<typeof homeView>>;
  };
  const org = async (tenant: string) =>
    ((await handles.sql(`SELECT org_id, space_id FROM sticks_tenants WHERE tenant = $1`, [tenant])) as Array<{ org_id: string; space_id: string }>)[0]!;
  const stick = (spaceId: string, userId: string, name: string, description: string) =>
    prisma.bot.create({ data: { spaceId, userId, name, description, instructions: "", color: "#3E63DD" } as never });
  /** A Stick has one thread. A run of the Stick for this person that waits with `blocks`. */
  const asks = async (bot: { id: string; spaceId: string }, userId: string, blocks: unknown[]) => {
    const thread =
      (await prisma.thread.findFirst({ where: { botId: bot.id } })) ??
      (await prisma.thread.create({ data: { spaceId: bot.spaceId, botId: bot.id, userId } }));
    const task = await prisma.task.create({ data: { spaceId: bot.spaceId, userId, botId: bot.id, threadId: thread.id, prompt: "A job.", status: "waiting_input" } });
    const run = await prisma.run.create({ data: { spaceId: bot.spaceId, userId, botId: bot.id, threadId: thread.id, taskId: task.id, status: "waiting_input", trigger: "user" } });
    const seq = await prisma.message.count({ where: { threadId: thread.id } });
    await prisma.message.create({ data: { threadId: thread.id, runId: run.id, seq: seq + 1, role: "bot", blocks: blocks as never } });
    return run;
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-home-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-home-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("gives each person their own questions and the credits they may see", async () => {
    await registerTenant(handles.sql, { tenant: "hub", site: "platform.usesticks.com", company: "Sticks Platforms", publicKey: publicRaw });
    await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: publicRaw });
    const platform = await signIn("hub", "platform.usesticks.com", "Administrator", "Sticks Owner");
    const owner = await signIn("acme", "acme.usesticks.com", "owner@example.com", "Sticks Owner");
    const admin = await signIn("acme", "acme.usesticks.com", "admin@example.com", "Sticks Admin");
    const acme = await org("acme");
    const [ownerId, adminId] = ["acme/owner@example.com", "acme/admin@example.com"];

    expect((await home(owner)).waiting).toEqual({ count: 0, first: null });

    const sipho = await stick(acme.space_id, ownerId, "Sipho", "Sales (He/him)\nSends quotes");
    const first = await asks(sipho, ownerId, [{ kind: "ask", text: "Should I send the quote?", status: "pending", actions: [{ id: "yes", label: "Send" }] }]);
    await asks(sipho, ownerId, [{ kind: "ask", text: "Which branch?", status: "pending", actions: [{ id: "a", label: "One" }] }]);
    await asks(sipho, ownerId, [{ kind: "ask", text: "Old", status: "answered", answer: "yes" }]);

    const mine = await home(owner, "?tz=Africa/Johannesburg&since=2026-01-01");
    expect(mine.waiting.count).toBe(2);
    expect(mine.waiting.first).toMatchObject({ question: "Should I send the quote?", site: null, answer_by: null, stick: { name: "Sipho", role: "Sales (He/him)", color: "#3E63DD", pronouns: "he" } });
    // Nobody else, in the business or on the platform, sees the owner's questions, and a business never gets `platform`.
    expect((await home(admin)).waiting.count).toBe(0);
    expect((await home(platform)).waiting.count).toBe(0);
    expect(mine).not.toHaveProperty("platform");
    expect(await home(platform)).toHaveProperty("platform");
    // Another owner of the platform's own business isn't the platform's owner (agent queue item 385).
    expect(await home(await signIn("hub", "platform.usesticks.com", "second@example.com", "Sticks Owner"))).not.toHaveProperty("platform");

    // Credits: 5 on a Claude model for the owner, 2 on another model for the admin.
    await handles.sql(CREDIT_RUNS_TABLE_SQL);
    await handles.sql(CREDIT_RUNS_STICK_SQL);
    const second = await asks(sipho, adminId, [{ kind: "text", text: "Busy" }]);
    await prisma.run.update({ where: { id: first.id }, data: { modelId: "anthropic/claude-test" } as never });
    await prisma.run.update({ where: { id: second.id }, data: { modelId: "openai/gpt-test" } as never });
    for (const [id, used] of [[first.id, 50_000], [second.id, 20_000]] as const) {
      await handles.sql(`INSERT INTO sticks_credit_runs (run_id, block_micros, used_micros, stick_id) VALUES ($1, 500000, $2, $3)`, [id, used, sipho.id]);
    }
    const deps = { prisma: handles.prisma, query: handles.sql, metered: true, asSystem: <T>(fn: () => Promise<T>) => runAsSystem("home test", fn) };
    const see = (userId: string, role: string, tenant: { org_id: string }, isPlatform = false) =>
      homeView(deps, { userId, org: tenant.org_id, role, platform: isPlatform }, { zone: "Africa/Johannesburg", since: new Date(NOW.getTime() - 86_400_000).toISOString() });
    expect((await see(ownerId, "owner", acme)).credits).toMatchObject({ total: 7 });
    expect((await see(ownerId, "member", acme)).credits).toMatchObject({ total: 5 });
    expect(await see(ownerId, "owner", acme)).not.toHaveProperty("platform");
    const all = await see("hub/Administrator", "owner", await org("hub"), true);
    expect(all.credits).toMatchObject({ total: 0 });
    expect(all.platform).toMatchObject({ credits: { total: 7 }, claude_spent_usd: 0.05 });
    // An admin of the platform's own business does not see the other businesses' credits.
    expect(await see("hub/Administrator", "admin", await org("hub"), true)).not.toHaveProperty("platform");
  }, 120_000);

  it("sends an answer back to the Stick, for the person it was asked of only", async () => {
    await registerTenant(handles.sql, { tenant: "beta", site: "beta.usesticks.com", company: "Beta", publicKey: publicRaw });
    const owner = await signIn("beta", "beta.usesticks.com", "owner@example.com", "Sticks Owner");
    const admin = await signIn("beta", "beta.usesticks.com", "admin@example.com", "Sticks Admin");
    const beta = await org("beta");
    const mine = "beta/owner@example.com";
    const buttons = { kind: "ask", text: "Send it?", status: "pending", actions: [{ id: "yes", label: "Send" }, { id: "deny", label: "Don't send" }] };
    await asks(await stick(beta.space_id, mine, "Thandi", "Sales"), mine, [{ kind: "text", text: "Two customers asked." }, buttons]);
    await asks(await stick(beta.space_id, mine, "Ayanda", "Sales"), mine, [{ kind: "ask", text: "What should I call it?", status: "pending" }]);
    const waiting = async (bearer: string) =>
      ((await (await handles.app.request("/internal/waiting", { headers: { authorization: `Bearer ${bearer}` } })).json()) as { items: AnswerCard[] }).items;
    const answer = async (bearer: string, body: unknown) => {
      const res = await handles.app.request("/internal/waiting/answer", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };

    const [card, open] = await waiting(owner);
    expect(card).toMatchObject({ full: "Send it?", said: "Two customers asked.", typed: false, in_app: false, options: [{ id: "yes", label: "Send" }, { id: "deny", label: "Don't send" }] });
    expect(open).toMatchObject({ full: "What should I call it?", typed: true, in_app: false, options: [] });
    expect(await waiting(admin)).toEqual([]);
    expect((await answer(admin, { message: card!.message, option: "yes" })).status).toBe(409);
    expect((await answer(owner, { message: card!.message, option: "other" })).status).toBe(400);
    const sent = [await answer(owner, { message: card!.message, option: "yes" }), await answer(owner, { message: open!.message, text: "Bakery" })];
    expect({ sent, left: (await waiting(owner)).map((c) => c.full) }).toEqual({ sent: [{ status: 200, body: { answered: true } }, { status: 200, body: { answered: true } }], left: [] });
    expect((await answer(owner, { message: card!.message, option: "yes" })).status).toBe(409);
  }, 120_000);

  // Agent queue item 748: the email that a Stick wrote goes out in its person's own words.
  it("puts the person's own words in an email before it goes, and nothing else of theirs", async () => {
    await registerTenant(handles.sql, { tenant: "zeta", site: "zeta.usesticks.com", company: "Zeta", publicKey: publicRaw });
    const [owner, admin] = [await signIn("zeta", "zeta.usesticks.com", "owner@example.com", "Sticks Owner"), await signIn("zeta", "zeta.usesticks.com", "admin@example.com", "Sticks Admin")];
    const { space_id } = await org("zeta");
    const mine = "zeta/owner@example.com";
    const thandi = await stick(space_id, mine, "Thandi", "Sales");
    const request = { to: "zanele@example.com", subject: "Your quote", body: "Hi Zanele,\n\nIt is R100.\n" };
    const ownWords = { keys: { subject: "subject", body: "body" }, subject: request.subject, body: request.body };
    const card = async (effect: string) => {
      const text = `Send this email to ${request.to} from your Gmail?\n\nSubject: ${request.subject}\n\n${request.body.trim()}`;
      const run = await asks(thandi, mine, [{ kind: "ask", approvalEffectId: effect, text, about: "Send this email to zanele@example.com from your Gmail: Your quote", ownWords, app: "Gmail", status: "pending", actions: [{ id: "allow", label: "Allow once" }, { id: "always", label: "Always allow this kind of step" }, { id: "deny", label: "Deny" }] }]);
      await prisma.externalEffect.create({ data: { id: effect, spaceId: space_id, runId: run.id, kind: "gmail_send", idempotencyKey: effect, status: "intended", request } });
      return run;
    };
    const waiting = async () => ((await (await handles.app.request("/internal/waiting", { headers: { authorization: `Bearer ${owner}` } })).json()) as { items: AnswerCard[] }).items;
    const answer = async (bearer: string, body: unknown) =>
      (await handles.app.request("/internal/waiting/answer", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) })).status;
    const effect = (id: string) => prisma.externalEffect.findUniqueOrThrow({ where: { id }, select: { status: true, request: true } });

    const run = await card("effect-0748");
    const [open] = await waiting();
    expect(open!.change).toEqual({ kind: "email", subject: "Your quote", body: "Hi Zanele,\n\nIt is R100.", rest: "" });
    const yes = { message: open!.message, option: "allow", changed: { subject: "Your price", body: "Hi Zanele,\n\nIt is R500.", to: "other@example.com" } };
    expect(await answer(admin, yes)).toBe(409);
    expect(await answer(owner, { ...yes, option: "always" })).toBe(400);
    expect(await effect("effect-0748")).toEqual({ status: "intended", request });
    expect(await answer(owner, yes)).toBe(200);
    // What goes out is theirs, to whom the Stick asked; and the card that stays says so.
    expect(await effect("effect-0748")).toEqual({ status: "approved", request: { to: request.to, subject: "Your price", body: "Hi Zanele,\n\nIt is R500." } });
    const [said] = (await prisma.message.findFirstOrThrow({ where: { runId: run.id, role: "bot" } })).blocks as unknown as Array<Record<string, unknown>>;
    expect(said).toMatchObject({ status: "answered", answer: "allow", text: "Send this email to zanele@example.com from your Gmail?\n\nSubject: Your price\n\nHi Zanele,\n\nIt is R500.", about: "Send this email to zanele@example.com from your Gmail: Your price" });
    expect(await answer(owner, yes)).toBe(409);

    // A plain yes, as every app gives it, sends the Stick's own words.
    await card("effect-0749");
    expect(await answer(owner, { message: (await waiting())[0]!.message, option: "allow" })).toBe(200);
    expect(await effect("effect-0749")).toEqual({ status: "approved", request });
  }, 120_000);

  // Agent queue item 290: the app's Asks page.
  it("gives the app every question with its team chat, and the offers to the owner only", async () => {
    await registerTenant(handles.sql, { tenant: "gamma", site: "gamma.usesticks.com", company: "Gamma", publicKey: publicRaw });
    const owner = await signIn("gamma", "gamma.usesticks.com", "owner@example.com", "Sticks Owner");
    const admin = await signIn("gamma", "gamma.usesticks.com", "admin@example.com", "Sticks Admin");
    const gamma = await org("gamma");
    const mine = "gamma/owner@example.com";
    const get = async (bearer: string) => (await (await handles.app.request("/internal/asks", { headers: { authorization: `Bearer ${bearer}` } })).json()) as Asks;
    expect(await get(owner)).toEqual({ asks: [], instructions: [], routines: [] });

    const block = { kind: "ask", text: "Send it?", status: "pending", about: "Send it: to Zanele", actions: [{ id: "allow", label: "Allow once" }] };
    const [thandi, sipho, gone] = [await stick(gamma.space_id, mine, "Thandi", "Sales"), await stick(gamma.space_id, mine, "Sipho", "Stock"), await stick(gamma.space_id, mine, "Gone", "Sales")];
    const run = await asks(thandi, mine, [{ kind: "text", text: "Two customers asked." }, block]);
    const made = await handles.app.request("/rpc/groups/create", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${owner}` }, body: JSON.stringify({ json: { name: "Deliveries", botIds: [thandi.id, sipho.id] } }),
    });
    expect(made.status).toBe(200);
    const teamThread = await prisma.thread.findFirstOrThrow({ where: { groupId: { not: null }, spaceId: gamma.space_id } });
    const group = { id: teamThread.groupId! };
    const task = await prisma.task.create({ data: { spaceId: gamma.space_id, userId: mine, botId: sipho.id, threadId: teamThread.id, prompt: "A job.", status: "waiting_input" } });
    const teamRun = await prisma.run.create({ data: { spaceId: gamma.space_id, userId: mine, botId: sipho.id, threadId: teamThread.id, taskId: task.id, status: "waiting_input", trigger: "user" } });
    await prisma.message.create({ data: { threadId: teamThread.id, runId: teamRun.id, botId: sipho.id, seq: 1 + (await prisma.message.count({ where: { threadId: teamThread.id } })), role: "bot", blocks: [{ kind: "ask", text: "Who drives?", status: "pending" }] as never } });
    await openOffers(handles.sql, gamma.space_id);
    await openRoutineOffers(handles.sql, gamma.space_id, mine, () => "Gmail");
    const offer = (id: string, bot: string, proposed: string, at: string) =>
      handles.sql(`INSERT INTO sticks_instruction_offers (id, bot_id, proposed, created_at) VALUES ($1, $2, $3, $4)`, [id, bot, proposed, at]);
    await offer("i-old", thandi.id, "Old words", "2026-12-20T08:00:00Z");
    await offer("i-new", thandi.id, "New words", "2026-12-21T08:00:00Z");
    await offer("i-gone", gone.id, "Not shown", "2026-12-21T08:00:00Z");
    await prisma.bot.update({ where: { id: gone.id }, data: { archivedAt: new Date() } });
    await handles.sql(
      `INSERT INTO sticks_routine_offers (id, bot_id, user_id, app, jobs, timezone) VALUES ('r1', $1, $3, 'gmail', $2::jsonb, 'Africa/Johannesburg'), ('r2', $1, 'gamma/another@example.com', 'gmail', $2::jsonb, 'Africa/Johannesburg')`,
      [sipho.id, JSON.stringify([{ name: "Recap", days: ["fri"], time: "15:00", what: "I list who still waits." }]), mine],
    );

    const seen = await get(owner);
    expect(seen.asks).toMatchObject([
      { space: gamma.space_id, team: null, message: { runId: run.id, botId: thandi.id, blocks: [block] } },
      { space: gamma.space_id, team: { id: group.id, name: "Deliveries" }, message: { runId: teamRun.id, botId: sipho.id, blocks: [{ text: "Who drives?" }] } },
    ]);
    // Only the block that asks goes along, not what stands beside it.
    expect(seen.asks[0]!.message.blocks).toHaveLength(1);
    expect(seen.instructions).toMatchObject([{ id: "i-new", botId: thandi.id, proposed: "New words" }]);
    // The offer about another owner's app is theirs alone.
    expect(seen.routines).toMatchObject([{ id: "r1", botId: sipho.id, label: "Gmail" }]);
    // An admin of the same business has no questions here and may answer no offer; another business sees nothing of it.
    expect(await get(admin)).toEqual({ asks: [], instructions: [], routines: [] });
    await registerTenant(handles.sql, { tenant: "delta", site: "delta.usesticks.com", company: "Delta", publicKey: publicRaw });
    expect(await get(await signIn("delta", "delta.usesticks.com", "owner@example.com", "Sticks Owner"))).toEqual({ asks: [], instructions: [], routines: [] });

    // The website's answer to a team chat's question goes to that team chat.
    const sent = await handles.app.request("/internal/waiting/answer", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${owner}` }, body: JSON.stringify({ message: seen.asks[1]!.message.id, text: "Lerato" }),
    });
    expect({ status: sent.status, body: await sent.json() }).toEqual({ status: 200, body: { answered: true } });
    // A team chat that was put away asks nothing any more.
    await prisma.run.update({ where: { id: teamRun.id }, data: { status: "waiting_input" } });
    await prisma.message.update({ where: { id: seen.asks[1]!.message.id }, data: { blocks: [{ kind: "ask", text: "Who drives?", status: "pending" }] as never } });
    await prisma.chatGroup.update({ where: { id: group.id }, data: { archivedAt: new Date() } });
    expect((await get(owner)).asks.map((a) => a.message.runId)).toEqual([run.id]);
  }, 120_000);

  // Ray 2026-12-25: "Yes, build all three".
  it("lets a person approve a short email from the phone's notification, once, and gives them their morning brief", async () => {
    await registerTenant(handles.sql, { tenant: "epsilon", site: "epsilon.usesticks.com", company: "Epsilon", publicKey: publicRaw });
    const [owner, admin] = [await signIn("epsilon", "epsilon.usesticks.com", "owner@example.com", "Sticks Owner"), await signIn("epsilon", "epsilon.usesticks.com", "admin@example.com", "Sticks Admin")];
    const { space_id } = await org("epsilon");
    const mine = "epsilon/owner@example.com";
    const notes = async (bearer: string, query = "") => (await (await handles.app.request(`/internal/phone-notes${query}`, { headers: { authorization: `Bearer ${bearer}` } })).json()) as PhoneNotes;
    const reasons: string[] = [];
    const tap = async (bearer: string, body: unknown) => {
      const res = await handles.app.request("/internal/phone-notes", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
      const said = (await res.json()) as { error?: string; reason?: string };
      if (said.reason) reasons.push(said.reason);
      return [res.status, said.error ?? "sent"];
    };
    const [thandi, naledi] = [await stick(space_id, mine, "Thandi", "Sales"), await stick(space_id, mine, "Naledi", "Chief of staff")];
    const draft = { kind: "email", to: "orders@mokoena.example", subject: "Your quote", body: "Paving: R18,400." };
    await asks(thandi, mine, [{ kind: "ask", text: `Send this email to ${draft.to} from your Gmail?\n\nSubject: ${draft.subject}\n\n${draft.body}`, status: "pending", actions: [{ id: "allow", label: "Send" }, { id: "deny", label: "Don't send" }], app: "Gmail" }]);

    const { asks: [ask], brief } = await notes(owner);
    expect(ask).toMatchObject({ stick: { id: thandi.id, name: "Thandi" }, one_tap: true, draft });
    expect(brief).toBeNull();
    expect(await notes(admin)).toEqual({ asks: [], brief: null });
    const yes = { message: ask!.message, seal: ask!.seal, yes: true };
    expect(await tap(admin, yes)).toEqual([409, "not_waiting"]);
    expect(await tap(owner, { ...yes, seal: "another" })).toEqual([409, "changed"]);
    // Two phones at the same moment: it goes out once.
    expect((await Promise.all([tap(owner, yes), tap(owner, yes)])).map(([, said]) => said).sort(), reasons.join(" | ")).toEqual(["not_waiting", "sent"]);
    expect(await tap(owner, yes)).toEqual([409, "not_waiting"]);

    // The morning brief: whose it is, and its words once it is there.
    await handles.sql(
      `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, "nextRunAt", "createdAt", "updatedAt")
       VALUES ('brief-epsilon', $1, $2, $3, 'Morning brief', 'x', $4, 'Africa/Johannesburg', true, true, now() + interval '1 day', now(), now())`,
      [space_id, naledi.id, mine, ["30 7 * * 1-5"]],
    );
    expect((await notes(owner)).brief).toEqual({ stick: naledi.id, text: null });
    const run = await asks(naledi, mine, [{ kind: "text", text: "Good morning. Revenue was R4,250." }]);
    await prisma.run.update({ where: { id: run.id }, data: { status: "completed", completedAt: NOW, routineId: "brief-epsilon" } });
    expect((await notes(owner)).brief).toEqual({ stick: naledi.id, text: "Good morning. Revenue was R4,250." });
    expect((await notes(owner, `?since=${encodeURIComponent(new Date(NOW.getTime() + 60_000).toISOString())}`)).brief).toEqual({ stick: naledi.id, text: null });
    expect((await notes(admin)).brief).toBeNull();
    await handles.sql(`UPDATE routines SET active = false WHERE id = 'brief-epsilon'`, []);
    expect((await notes(owner)).brief).toBeNull();
  }, 120_000);

  it("keeps the owner's own times for the business and counts the emails its Sticks sent", async () => {
    await registerTenant(handles.sql, { tenant: "zeta", site: "zeta.usesticks.com", company: "Zeta", publicKey: publicRaw });
    const [owner, admin] = [await signIn("zeta", "zeta.usesticks.com", "owner@example.com", "Sticks Owner"), await signIn("zeta", "zeta.usesticks.com", "admin@example.com", "Sticks Admin")];
    await registerTenant(handles.sql, { tenant: "eta", site: "eta.usesticks.com", company: "Eta", publicKey: publicRaw });
    const other = await signIn("eta", "eta.usesticks.com", "owner@example.com", "Sticks Owner");
    const get = async (bearer: string, query = "") => (await handles.app.request(`/internal/own-times${query}`, { headers: { authorization: `Bearer ${bearer}` } })).json();
    const set = async (bearer: string, body: unknown) =>
      (await handles.app.request("/internal/own-times", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) })).status;
    expect(await get(owner)).toEqual({ times: null, emails: 0, may_set: true });
    const times = { invoice: 10, quote: 30, email: 5 };
    expect([await set(admin, times), await set(owner, { ...times, email: "5" }), await set(owner, times)]).toEqual([403, 400, 200]);

    const thandi = await stick((await org("zeta")).space_id, "zeta/owner@example.com", "Thandi", "Sales");
    await noteMail(handles.sql, thandi.id, "gmail_send", { id: "m1" });
    await noteMail(handles.sql, thandi.id, "gmail_send", { error: "no" });
    await noteMail(handles.sql, thandi.id, "gmail_search", { id: "m1" });
    // 23:30 on the 11th and 00:30 on the 12th in Johannesburg: only the second is in the seven days that end on the 18th.
    await handles.sql(`INSERT INTO sticks_sent_mail (id, bot_id, at) VALUES ('a', $1, '2026-12-11T21:30:00Z'), ('b', $1, '2026-12-11T22:30:00Z'), ('c', $1, '2026-12-18T21:59:00Z'), ('d', $1, '2026-12-18T22:01:00Z')`, [thandi.id]);
    expect(await get(admin, "?until=2026-12-18&tz=Africa/Johannesburg")).toEqual({ times, emails: 2, may_set: false });
    expect(((await get(owner)) as { emails: number }).emails).toBeGreaterThanOrEqual(1);
    expect(await get(other, "?until=2026-12-18&tz=Africa/Johannesburg")).toEqual({ times: null, emails: 0, may_set: true });
  }, 120_000);

  it("refuses anyone who is not signed in", async () => {
    expect((await handles.app.request("/internal/asks")).status).toBe(401);
    expect((await handles.app.request("/internal/home")).status).toBe(401);
    expect((await handles.app.request("/internal/waiting")).status).toBe(401);
    for (const path of ["/internal/phone-notes", "/internal/own-times"]) {
      expect([(await handles.app.request(path)).status, (await handles.app.request(path, { method: "POST", body: "{}" })).status]).toEqual([401, 401]);
    }
    expect((await handles.app.request("/internal/waiting/answer", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await handles.app.request("/internal/home", { headers: { authorization: "Bearer nobody" } })).status).toBe(401);
  });
});
