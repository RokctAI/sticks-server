import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { answerRunInput, askAnswerHooks, pressOnlyCards } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { stickUserName } from "./pulsar-signing.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";
import { answerCallCard, askToCall, CALL_CARD_PATH, type CallDeps, callPass, isCallCard, LATER, LATER_MS, NEXT_DAY_MS, NO_ANSWER, SPOKE, WONT } from "./call-card.js";
import { tenderAskStore } from "./tender-ask-store.js";

// A Stick asks the person it works for to call somebody (agent queue item 871), on a real Postgres with the engine's own tables,
// route and answer path. Pulsar is a stand-in that knows one customer. All people and numbers are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0871";
const AUTH_SECRET = "auth-secret-for-tests-" + "0871-0871-0871";
const OWNER = "thandi@bakery.test";
const CLERK = "sam@bakery.test";
const SITE = "bakery.usesticks.com";
const CALL = { who: "Sipho Nkosi", why: "Invoice INV-0142 is 12 days late, and two emails got no answer.", say: ["Ask on which day it will be paid."], about: "INV-0142" };

describe("a Stick asks a person to call somebody", () => {
  let pg: DisposablePostgres, handles: EngineHandles, prisma: PrismaClient, pulsar: Server, tenant: Tenant, deps: CallDeps;
  let secrets = "", dataDir = "", stick = "", owner = "", clerk = "", thread = "";
  const lookedUp: Array<{ name: unknown; who: unknown }> = [];
  const started: string[] = [];
  let works = true;

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { cmd?: string; payload?: { name?: string } };
        const reply = (answer: unknown) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(answer));
        };
        if (req.url === "/sticks/directors") return reply({ ok: true });
        if (body.cmd === "api.erp.phone_people.find_for") {
          lookedUp.push({ name: body.payload?.name, who: req.headers["x-requested-by"] });
          if (body.payload?.name === "Sipho Nkosi") return reply({ message: { name: "C-1", title: "Sipho Nkosi", kind: "customer", numbers: ["072 555 0142"] } });
          if (body.payload?.name === "Lerato") return reply({ message: { name: "C-2", title: "Lerato", kind: "supplier", numbers: ["082 000 0101", "082 000 0102"] } });
          if (/^Person \d$/.test(body.payload?.name ?? "")) return reply({ message: { name: "P", title: body.payload?.name, kind: "customer", numbers: [`083 000 010${body.payload?.name?.at(-1)}`] } });
          return reply({ message: { problem: `Nobody called “${body.payload?.name}” is among the customers.` } });
        }
        return reply({ message: {} });
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-call-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-call-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    stick = (await startOnboardingSession(handles.sql, "onboarding-token-0871", AUTH_SECRET, new Date(), { tenant: "bakery", site: SITE, company: "Bakery", aiEnabled: true })).stickId;
    tenant = await registerTenant(handles.sql, { tenant: "bakery", site: SITE, company: "Bakery", publicKey: Buffer.alloc(32, 7).toString("base64") });
    await setTenantPulsar(handles.sql, "bakery", pulsarUrl);
    await saveStickToken(handles.sql, stick, stickUserName(stick), `stk_${stick}`, ENGINE_SECRET);
    await keepAsChiefOfStaff(handles.sql, stick, true);
    owner = engineUserId(tenant, OWNER);
    clerk = engineUserId(tenant, CLERK);
    await openPulsarSession(handles.sql, { user: OWNER, role: "owner", tenant: "bakery", guest: false }, AUTH_SECRET, new Date(), {
      orgId: tenant.orgId, spaceId: tenant.spaceId, userId: owner, userPrefix: tenant.userPrefix, platform: tenant.platform,
    });
    await openPulsarSession(handles.sql, { user: CLERK, role: "member", tenant: "bakery", guest: false }, AUTH_SECRET, new Date(), {
      orgId: tenant.orgId, spaceId: tenant.spaceId, userId: clerk, userPrefix: tenant.userPrefix, platform: tenant.platform,
    });
    thread = (await prisma.bot.findUniqueOrThrow({ where: { id: stick }, include: { thread: true } })).thread!.id;
    const store = tenderAskStore({ prisma, realtime: { publish: async () => {}, subscribe: async () => () => {} } as never, enqueue: async () => {} });
    deps = {
      query: handles.sql,
      gateway: async () => async (_cmd, payload) => ({ title: String(payload.name), kind: "customer", numbers: [`084 ${String([...String(payload.name)].reduce((n, c) => n * 31 + c.charCodeAt(0), 7) % 10_000_000).padStart(7, "0")}`] }),
      typed: async () => [],
      postAsk: (s, text, detail, actions) => store.postAsk(s, text, detail, undefined, { actions, task: "test", json: true }),
      postNote: (s, text) => store.postNote(s, text),
      closeAsk: (a) => store.closeAsk(a),
      startStick: async (_s, prompt) => void started.push(prompt),
      keep: (s, words) => store.keepTask(s, words),
      read: (id) => store.readTask(id),
      onDuty: async () => works,
    };
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    askAnswerHooks.length = 0;
    pressOnlyCards.length = 0;
    sticksRunNotes.length = 0;
  });

  type Row = { id: string; user_id: string; words: string; run_id: string; message_id: string; tries: number; again_at: Date | null; answer: string | null };
  const rows = async () => (await handles.sql(`SELECT * FROM sticks_call_card ORDER BY created_at, id`, [])) as Row[];
  const run = async (userId: string, more: { trigger?: string } = {}) => {
    const at = { spaceId: tenant.spaceId, botId: stick, threadId: thread, userId, status: "completed" };
    const task = await prisma.task.create({ data: { ...at, prompt: "test" } });
    return (await prisma.run.create({ data: { ...at, trigger: "user", ...more, taskId: task.id } })).id;
  };
  /** ask_to_call as a run sends it. */
  const ask = async (body: unknown, who = OWNER, secret = ENGINE_SECRET, chat = thread) => {
    const res = await handles.app.request(CALL_CARD_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "x-sticks-stick": stick, "x-sticks-thread": chat, "x-sticks-run": await run(who === OWNER ? owner : clerk), ...(who ? { "x-sticks-requested-by": who } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const input = (row: Row, answer: string, by = owner) => ({ spaceId: tenant.spaceId, threadId: thread, runId: row.run_id, messageId: row.message_id, answeredByUserId: by, answer });
  const blockOf = async (messageId: string) => ((await prisma.message.findUniqueOrThrow({ where: { id: messageId } })).blocks as Array<Record<string, unknown>>)[0]!;
  const startedByEngine = async () =>
    (await prisma.run.findMany({ where: { botId: stick, trigger: "follow_up" }, include: { task: true }, orderBy: { createdAt: "asc" } })).map((r) => r.task.prompt);
  const at = { get stick() { return stick; }, get thread() { return thread; }, get userId() { return owner; }, name: OWNER, routine: false };

  it("puts one card in the chat, with the number out of the business's records", async () => {
    expect((await ask(CALL, OWNER, "not-the-secret")).status).toBe(401);
    expect((await ask(CALL, "")).body).toHaveProperty("error");
    expect((await ask(CALL, OWNER, ENGINE_SECRET, "another-chat")).body).toHaveProperty("error");
    expect((await ask({ ...CALL, who: "Nobody" })).body.error).toMatch(/Nobody called “Nobody”.*No card was shown/);
    expect(await rows().catch(() => [])).toEqual([]);

    expect((await ask({ ...CALL, number: "0600000000" })).body).toMatchObject({ card_shown: true });
    expect(lookedUp.at(-1)).toEqual({ name: "Sipho Nkosi", who: OWNER });
    const [row] = await rows();
    const block = await blockOf(row!.message_id);
    expect(block.text).toContain("Can you call Sipho Nkosi?\n072 555 0142 (customer)");
    expect(block.text).toContain("I read another number somewhere"); // the one it gave stands in no record
    expect(JSON.stringify(block)).not.toContain("0600000000");
    expect(block.recommend).toBe(false); // or a launcher would offer "We spoke" as Approve
    // What the card says is kept as an encrypted task, not in the table.
    expect(JSON.stringify(row)).not.toMatch(/Sipho|555/);
    // Another card for the same person isn't shown while this one waits.
    expect((await ask({ ...CALL, why: "Again" })).body).toMatchObject({ card_shown: false });
    expect(await rows()).toHaveLength(1);
  });

  it("only the person who was asked answers it, by its own box and not by words typed in the chat", async () => {
    const [row] = await rows();
    expect(await isCallCard(handles.sql, row!.run_id)).toBe(true);
    expect(await Promise.all(pressOnlyCards.map((is) => is(row!.run_id)))).toContain(true);
    expect(await answerRunInput(prisma, input(row!, SPOKE.id, clerk) as never)).toBe(true);
    expect((await rows())[0]!.answer).toBeNull();
    expect(await answerRunInput(prisma, input(row!, "The invoice went to the wrong person. Payment comes on Friday.") as never)).toBe(true);
    expect(await answerRunInput(prisma, input(row!, SPOKE.id) as never)).toBe(true); // a second press changes nothing
    expect((await rows())[0]).toMatchObject({ answer: "spoke" });
    expect(await blockOf(row!.message_id)).toMatchObject({ status: "answered", answer: "The invoice went to the wrong person. Payment comes on Friday." });
    const prompts = (await startedByEngine()).filter((p) => p.includes("Sipho Nkosi"));
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('"The invoice went to the wrong person. Payment comes on Friday."');
    expect(await isCallCard(handles.sql, row!.run_id)).toBe(false);
    // Any other card is left to whoever it belongs to.
    expect(await answerCallCard(deps, { ...input(row!, SPOKE.id), messageId: "another" })).toBe(false);
  });

  it("takes a number that the person typed in this chat themselves, without a record", async () => {
    const before = lookedUp.length;
    const seq = await prisma.message.count({ where: { threadId: thread } });
    await prisma.message.create({ data: { threadId: thread, seq: seq + 1000, role: "user", authorUserId: owner, blocks: [{ kind: "text", text: "The plumber is on 060 123 4567" }] as never } });
    expect((await ask({ ...CALL, who: "The plumber", number: "0601234567" })).body).toMatchObject({ card_shown: true });
    expect(lookedUp).toHaveLength(before);
    const row = (await rows()).at(-1)!;
    expect((await blockOf(row.message_id)).text).toContain("Can you call The plumber?\n0601234567\n");
    await answerRunInput(prisma, input(row, WONT.id) as never);
    expect((await startedByEngine()).at(-1)).toContain("won't call The plumber");
  });

  it("comes back after Remind me later and the day after No answer, only when the Stick works, and stops after three", async () => {
    const t0 = new Date("2027-01-04T08:00:00Z");
    expect(await askToCall(deps, at, { ...CALL, who: "Lerato" }, t0)).toMatchObject({ card_shown: true });
    const card = async () => (await rows()).at(-1)!;
    let row = await card();
    await answerCallCard(deps, input(row, LATER.id), t0);
    expect(await blockOf(row.message_id)).toMatchObject({ status: "answered", answer: LATER.id });
    expect(await callPass(deps, new Date(t0.getTime() + LATER_MS - 1))).toBe(0);
    works = false;
    expect(await callPass(deps, new Date(t0.getTime() + LATER_MS))).toBe(0);
    works = true;
    expect(await callPass(deps, new Date(t0.getTime() + LATER_MS))).toBe(1);
    expect(await callPass(deps, new Date(t0.getTime() + LATER_MS))).toBe(0);
    // While it is put off or open, no second one is asked for.
    expect(await askToCall(deps, at, { ...CALL, who: "Lerato" }, t0)).toMatchObject({ card_shown: false });
    let now = new Date(t0.getTime() + LATER_MS);
    for (const tries of [1, 2]) {
      row = await card();
      expect((await blockOf(row.message_id)).text).toContain("Can you call Lerato?");
      await answerCallCard(deps, input(row, NO_ANSWER.id), now);
      expect(await card()).toMatchObject({ tries, answer: null });
      now = new Date(now.getTime() + NEXT_DAY_MS);
      expect(await callPass(deps, now)).toBe(1);
    }
    expect(started).toEqual([]);
    await answerCallCard(deps, input(await card(), NO_ANSWER.id), now);
    expect(await card()).toMatchObject({ tries: 3, answer: "no_answer", again_at: null });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatch(/3 times and got no answer/);
  });

  it("shows no more than three open cards, and a routine doesn't ask again after I won't call", async () => {
    const now = new Date();
    for (const [i, who] of ["Ann", "Bea", "Cas"].entries()) expect(await askToCall(deps, at, { ...CALL, who }, new Date(now.getTime() + i)), who).toMatchObject({ card_shown: true });
    expect(await askToCall(deps, at, { ...CALL, who: "Dan" }, now)).toMatchObject({ card_shown: false });
    const ann = (await rows()).at(-4)!; // Lerato's, of 4 January, comes after these three
    await answerCallCard(deps, input(ann, WONT.id), now);
    expect(started.at(-1)).toContain("won't call Ann");
    expect(await askToCall(deps, { ...at, stick, thread, userId: owner, routine: true }, { ...CALL, who: "Ann" }, now)).toMatchObject({ card_shown: false });
    expect(await askToCall(deps, at, { ...CALL, who: "Ann" }, now)).toMatchObject({ card_shown: true });
  });
});
