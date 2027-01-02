import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { waitingRows } from "./home.js";
import { type PrismaClient } from "../../../packages/db/src/index.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import { storedMessageBlocks } from "../../../packages/db/src/threads/message-blocks.ts";
import { answerRunInput, askAnswerHooks, pressOnlyCards } from "../../../packages/db/src/threads/thread-ask.ts";
import { InMemoryRealtimeFanout } from "../../../packages/adapters/src/index.ts";
import { SENIOR_ASKED_SQL, SENIOR_ASKED_TABLE_SQL } from "./handed-on.js";
import { answerRelayed, isRelayed, RELAYED_ASKS_TABLE_SQL, RELAYED_PLACE_SQL, type RelayDeps, relayPass } from "./relayed-asks.js";
import { startedFrom } from "./run-from.js";
import { tenderAskStore } from "./tender-ask-store.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import type { NodeEnv } from "./serve.js";
import { registerTenant } from "./tenants.js";

// Ray 2027-01-01, on a real Postgres: what a Stick of his own company asks him also stands in his senior chief of staff's
// chat, one answer closes it in both places, and nothing of a customer's business ever comes there.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0160";
const AUTH_SECRET = "auth-secret-for-tests-" + "0160-0160-0160";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const RAY = "ray@usesticks.com";
const PLATFORM = "platform.usesticks.com";

describe("a company's cards in the senior chief's chat", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let nonce = 0;

  const register = (tenant: string) => registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: publicRaw });
  const signIn = async (tenant: string, user: string, role: string, platformSite?: string) => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant, user, role, exp: now + 300, ...(platformSite ? { platform_site: platformSite } : {}) }, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: `${tenant}.usesticks.com` }, nowSeconds: now, nonce: `n${(nonce += 1)}`,
    });
    const front = pulsarFront(handles.app, {
      query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "",
      env: { HUB_ADMIN_EMAIL: RAY, STICKS_HUB_TEAM_SPACE: "1" },
    });
    const authorization = `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    const res = await front.fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization } }), {} as NodeEnv);
    expect(res.status).toBe(200);
  };
  let prisma: PrismaClient;
  let deps: RelayDeps;
  let senior: { id: string; thread: string; userId: string };
  const YES_NO = [{ id: "choice-1", label: "Yes" }, { id: "choice-2", label: "No" }];
  const sys = <T>(fn: () => Promise<T>) => runAsSystem("test", fn);

  /** A Stick of this company asks this person, in a run that somebody else's message (`bot_message`) or their own started. */
  const asks = async (tenant: string, userId: string, text: string, trigger = "bot_message", more: Record<string, unknown> = {}, name = "Sipho", role = "Chief of Staff") => {
    const [t] = (await handles.sql(`SELECT space_id FROM sticks_tenants WHERE tenant = $1`, [tenant])) as Array<{ space_id: string }>;
    const bot =
      // Never the company's real chief of staff: its name comes from a list (stick-names.ts) and can be one of these.
      (await prisma.bot.findFirst({ where: { spaceId: t!.space_id, userId, name, spawnKey: null } })) ??
      (await prisma.bot.create({ data: { spaceId: t!.space_id, userId, name, description: role, instructions: "", color: "#3E63DD" } as never }));
    const store = tenderAskStore({ prisma: handles.prisma, realtime: new InMemoryRealtimeFanout(), enqueue: async () => {} });
    if (!(await prisma.thread.findFirst({ where: { botId: bot.id } }))) await prisma.thread.create({ data: { spaceId: bot.spaceId, botId: bot.id, userId } });
    const posted = (await sys(() => store.postBlocks({ id: bot.id, spaceId: bot.spaceId, userId }, [{ kind: "ask", text, status: "pending", actions: YES_NO, ...more }], "A job.")))!;
    await prisma.run.update({ where: { id: posted.runId }, data: { trigger } });
    return posted;
  };
  const block = async (messageId: string) => (await deps.blocksOf(messageId))!.find((b) => (b as { kind: string }).kind === "ask") as Record<string, unknown>;
  /** The open cards in the senior chief's chat, newest last. */
  const copies = async () => {
    const rows = await prisma.message.findMany({ where: { threadId: senior.thread, role: "bot" }, orderBy: { seq: "asc" }, select: { id: true, runId: true, blocks: true } });
    return rows.flatMap((m) => (m.blocks as Array<Record<string, unknown>>).filter((b) => b.relayed === true && b.status === "pending").map((b) => ({ id: m.id, run: m.runId!, text: String(b.text) })));
  };
  const answer = (c: { id: string; run: string }, option: string, by = senior.userId) =>
    sys(async () => {
      const at = (await prisma.run.findUniqueOrThrow({ where: { id: c.run } })).spaceId;
      return answerRunInput(handles.prisma, { spaceId: at, threadId: senior.thread, runId: c.run, messageId: c.id, answeredByUserId: by, answer: option });
    });

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-relayed-asks-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-relayed-asks-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    for (const tenant of ["hub", "acme", "globex"]) await register(tenant);
    await signIn("hub", "Administrator", "Sticks Owner");
    // As the hub's own Administrator has it live (pulsar-session.ts userIdentity reads the process's own settings).
    await handles.sql(`UPDATE "user" SET email = $1 WHERE id = 'hub/Administrator'`, [RAY]);
    for (const tenant of ["acme", "globex"]) await signIn(tenant, RAY, tenant === "acme" ? "Sticks Owner" : "Sticks Admin", PLATFORM);
    await signIn("globex", "owner@globex.co", "Sticks Owner"); // a customer's business that he looks after
    prisma = asSystem(handles.prisma);
    const [s] = (await handles.sql(`SELECT b.id, b."userId", t.id AS thread FROM bots b JOIN threads t ON t."botId" = b.id WHERE b."spawnKey" = $1`, [SENIOR_CHIEF_SPAWN_KEY])) as Array<typeof senior>;
    senior = s!;
    const store = tenderAskStore({ prisma: handles.prisma, realtime: new InMemoryRealtimeFanout(), enqueue: async () => {} });
    // A new business's chief of staff says hello by itself, with a question of its own, sooner or later. Here only made-up ones ask.
    await handles.sql(`UPDATE bots SET "archivedAt" = now() WHERE "userId" LIKE 'acme/%' OR "userId" LIKE 'globex/%'`);
    deps = {
      run: (id) => prisma.run.findUnique({ where: { id }, select: { id: true, botId: true, spaceId: true, userId: true, trigger: true, sourceMessageId: true, delegatedFromRunId: true, routineId: true } }),
      senderRunOf: async (id) => {
        const sent = ((await prisma.message.findUnique({ where: { id } }))?.blocks as Array<{ returnToMessageId?: string }>)[0]?.returnToMessageId;
        return sent ? ((await prisma.message.findUnique({ where: { id: sent } }))?.runId ?? undefined) : undefined;
      },
      startedFrom: (id) => startedFrom(handles.sql, id),
      query: handles.sql, env: { HUB_ADMIN_EMAIL: RAY },
      waiting: (userId) => sys(() => waitingRows(handles.prisma, userId)),
      blocksOf: (id) => sys(async () => {
        const m = await handles.prisma.message.findUnique({ where: { id } });
        return m ? storedMessageBlocks(m as never) : undefined;
      }),
      businessName: async () => "Karoo Ceramics",
      postCard: (to, blocks, task) => sys(() => store.postBlocks(to, blocks, task)),
      postNote: (to, text) => sys(() => store.postNote(to, text)),
      closeAsk: (a) => sys(() => store.closeAsk(a)),
      answer: (input) => sys(() => answerRunInput(handles.prisma, input)),
    };
    askAnswerHooks.length = 0;
    pressOnlyCards.length = 0;
    askAnswerHooks.push((input) => answerRelayed(deps, input));
    pressOnlyCards.push((run) => isRelayed(handles.sql, run));
  }, 600_000);

  afterAll(async () => {
    askAnswerHooks.length = 0;
    pressOnlyCards.length = 0;
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("stands there once, and one answer closes it in both places", async () => {
    const asked = await asks("acme", `acme/${RAY}`, "Hire Anna as cashier?");
    expect(await relayPass(deps)).toEqual({ copied: 1, closed: 0 });
    expect(await relayPass(deps)).toEqual({ copied: 0, closed: 0 });
    const [copy] = await copies();
    expect(copy!.text).toBe("Sipho of Karoo Ceramics asks: Hire Anna as cashier?");
    expect(await answer(copy!, "choice-1")).toBe(true);
    expect(await copies()).toEqual([]);
    expect(await block(copy!.id)).toMatchObject({ status: "answered", answer: "choice-1" });
    expect(await block(asked.messageId)).toMatchObject({ status: "answered", answer: "choice-1" });
    const run = await prisma.run.findUniqueOrThrow({ where: { id: asked.runId }, include: { task: true } });
    expect(run.status).not.toBe("waiting_input");
    expect(run.task.prompt).toContain("Yes");
    expect((await prisma.run.findUniqueOrThrow({ where: { id: copy!.run } })).status).toBe("completed");
    expect(await relayPass(deps)).toEqual({ copied: 0, closed: 0 });
  });

  it("takes his own words where the question offers choices", async () => {
    const asked = await asks("acme", `acme/${RAY}`, "Which clay?");
    await relayPass(deps);
    const [copy] = await copies();
    await answer(copy!, "The red one from Sutherland");
    expect(await block(asked.messageId)).toMatchObject({ status: "answered", answer: "The red one from Sutherland" });
    expect(await copies()).toEqual([]);
  });

  it("closes the copy when he answers in the company's own chat", async () => {
    const asked = await asks("acme", `acme/${RAY}`, "Order more clay?");
    await relayPass(deps);
    const [copy] = await copies();
    const at = await prisma.run.findUniqueOrThrow({ where: { id: asked.runId } });
    await sys(() => answerRunInput(handles.prisma, { spaceId: at.spaceId, threadId: at.threadId, runId: asked.runId, messageId: asked.messageId, answeredByUserId: at.userId, answer: "choice-2" }));
    expect(await relayPass(deps)).toEqual({ copied: 0, closed: 1 });
    expect(await block(copy!.id)).toMatchObject({ status: "answered", answer: "choice-2" });
  });

  it("brings nothing of a customer's business, and nothing that somebody else is asked", async () => {
    await asks("globex", `globex/${RAY}`, "Pay the rent?");
    await asks("globex", "globex/owner@globex.co", "Pay the staff?");
    expect(await relayPass(deps)).toEqual({ copied: 0, closed: 0 });
    expect(await copies()).toEqual([]);
  });

  it("brings only the chief of staff's cards, never those of the Sticks under it", async () => {
    await asks("acme", `acme/${RAY}`, "Save this sale?", "bot_message", {}, "Anna", "Cashier");
    await asks("acme", `acme/${RAY}`, "Hire Ben?", "bot_message", {}, "Bongani", "HR");
    expect(await relayPass(deps)).toEqual({ copied: 0, closed: 0 });
    expect(await copies()).toEqual([]);
  });

  it("brings a card of a Stick under it when he asked the senior one for the work, and one answer closes all three", async () => {
    // He asks the senior chief, who passes it to the company's chief, who hands it to HR.
    const first = await asks("acme", `acme/${RAY}`, "(the chief's own turn)", "follow_up");
    const chiefRun = await prisma.run.findUniqueOrThrow({ where: { id: first.runId } });
    await prisma.run.update({ where: { id: first.runId }, data: { status: "completed" } });
    const card = await asks("acme", `acme/${RAY}`, "Hire Ben for R9,000?", "bot_message", { recommend: false }, "Bongani", "HR");
    const sent = await prisma.message.create({ data: { threadId: chiefRun.threadId, seq: 9_001, role: "bot", botId: chiefRun.botId, runId: chiefRun.id, blocks: [{ kind: "bot_message_sent", toBotId: "b", toBotName: "Bongani", text: "Hire Ben" }] } as never });
    const hrRun = await prisma.run.findUniqueOrThrow({ where: { id: card.runId } });
    const got = await prisma.message.create({ data: { threadId: hrRun.threadId, seq: 9_001, role: "user", blocks: [{ kind: "bot_message_received", fromBotId: chiefRun.botId, fromBotName: "Sipho", text: "Hire Ben", returnToMessageId: sent.id }] } as never });
    await prisma.run.update({ where: { id: card.runId }, data: { sourceMessageId: got.id } });
    // Without the senior chief's ask it stays in the business, in the chat of the chief who handed it on.
    await relayPass(deps);
    const inChiefs = async () => (await deps.waiting(`acme/${RAY}`)).filter((w) => w.block.relayed === true);
    expect((await inChiefs()).map((w) => [w.waiting.stick.name, w.block.text, w.block.recommend])).toEqual([["Sipho", "Bongani asks: Hire Ben for R9,000?", false]]);
    expect(await copies()).toEqual([]);
    await handles.sql(SENIOR_ASKED_TABLE_SQL);
    await handles.sql(SENIOR_ASKED_SQL, [chiefRun.id]);
    await relayPass(deps);
    const [copy, ...more] = await copies();
    expect(more).toEqual([]);
    expect(copy!.text).toBe("Bongani of Karoo Ceramics asks: Hire Ben for R9,000?");
    expect(await block(copy!.id)).toMatchObject({ recommend: false });
    const [there] = await inChiefs();
    await answer(copy!, "choice-2");
    for (const id of [copy!.id, there!.waiting.message, card.messageId]) expect(await block(id)).toMatchObject({ status: "answered", answer: "choice-2" });
    expect(await copies()).toEqual([]);
    expect(await inChiefs()).toEqual([]);
  });

  it("knows the copies of an engine before this one", async () => {
    await handles.sql(`DROP TABLE sticks_relayed_asks`);
    await handles.sql(RELAYED_ASKS_TABLE_SQL);
    const old = `INSERT INTO sticks_relayed_asks (message_id, run_id, org_id, user_id) VALUES ('old', 'r', 'o', 'u')`;
    await handles.sql(old);
    await handles.sql(RELAYED_PLACE_SQL);
    await handles.sql(RELAYED_PLACE_SQL);
    expect(await handles.sql(`SELECT place FROM sticks_relayed_asks`)).toEqual([{ place: "senior" }]);
    await handles.sql(`INSERT INTO sticks_relayed_asks (message_id, place, run_id, org_id, user_id) VALUES ('old', 'chief', 'r', 'o', 'u')`);
    await expect(handles.sql(old)).rejects.toThrow();
    await handles.sql(`DELETE FROM sticks_relayed_asks`);
  });

  it("leaves a card alone while he is talking there, and brings it after ten minutes", async () => {
    const asked = await asks("acme", `acme/${RAY}`, "Paint them blue?", "user", { actions: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] });
    expect((await relayPass(deps)).copied).toBe(0);
    await prisma.message.update({ where: { id: asked.messageId }, data: { createdAt: new Date(Date.now() - 11 * 60_000) } });
    expect((await relayPass(deps)).copied).toBe(1);
  });

  it("takes an answer from him alone, and only while the company is his", async () => {
    const [copy] = await copies();
    await answer(copy!, "yes", "somebody-else");
    await answer(copy!, "what does it cost");
    expect(await copies()).toHaveLength(1);
    await handles.sql(`UPDATE member SET role = 'member' WHERE "userId" = $1`, [`acme/${RAY}`]);
    await answer(copy!, "yes");
    expect(await block(copy!.id)).toMatchObject({ answer: "No longer open" });
    expect((await prisma.run.findFirstOrThrow({ where: { status: "waiting_input", userId: `acme/${RAY}`, bot: { name: "Sipho" } } })).status).toBe("waiting_input");
    await asks("acme", `acme/${RAY}`, "Hire Ben?");
    expect((await relayPass(deps)).copied).toBe(0);
  });
});
