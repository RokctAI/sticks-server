import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sticksWaitNotice } from "../../../packages/adapters/src/messaging/bot-messages.ts";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";
import { instructionsVersionOf } from "../../../packages/adapters/src/tools/fleet/fleet-list.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askAnswerHooks, pressOnlyCards } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { eachOnce, homeView, isCopyHere, waitingRows } from "./home.js";
import { openAsks } from "./asks.js";
import { phoneNotes } from "./phone-notes.js";
import { openPulsarSession } from "./pulsar-session.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";
import { waitingCards } from "./waiting.js";

// Ray 2027-01-02: "if cards comes to chief and I accept in chief their choice need to relay back to where it came from so I don't go
// to that chat and find ask there". On a real Postgres, with the engine's own runs: the owner writes to the chief of staff, she hands
// the work to HR, his card stands in her chat too, and the owner answers it there. The model is upstream's scripted one. All made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0175";
const AUTH_SECRET = "auth-secret-for-tests-" + "0175-0175-0175";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const ANN = "ann@acme.co";
const WAIT = { timeout: 120_000, interval: 500 };

describe("a card in the chat of the chief of staff who passed the work on", { timeout: 300_000 }, () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let uri: URL;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let tenant: Tenant;
  const people: Record<string, { id: string; bearer: string }> = {};
  const stick: Record<string, { id: string }> = {};
  const sys = <T>(fn: () => Promise<T>) => runAsSystem("test", fn);

  const start = async () => {
    handles = await startEngine({
      // As on the live server, where the engine has an address; nobody answers as Pulsar here.
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example", STICKS_PULSAR_URL: "http://127.0.0.1:9" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
  };
  const stop = async () => {
    await handles?.stop();
    askAnswerHooks.length = 0;
    pressOnlyCards.length = 0;
    sticksRunNotes.length = 0;
  };
  const signIn = async (user: string, role: "owner" | "member") => {
    const id = engineUserId(tenant, user);
    const s = await openPulsarSession(handles.sql, { user, role, tenant: "acme", guest: false }, AUTH_SECRET, new Date(), {
      orgId: tenant.orgId, spaceId: tenant.spaceId, userId: id, userPrefix: tenant.userPrefix, platform: tenant.platform,
    });
    people[user] = { id, bearer: s.bearer };
  };
  const post = async (path: string, json: unknown, by = ANN) => {
    const res = await handles.app.request(path, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${people[by]!.bearer}` }, body: JSON.stringify({ json }) });
    expect(res.status, await res.clone().text()).toBeLessThan(400);
    return ((await res.json()) as { json?: { id?: string } }).json;
  };
  const hire = async (name: string, description: string, instructions = "", by = ANN) => {
    stick[name] = { id: (await post("/rpc/bots/create", { name, description, instructions }, by))!.id! };
  };
  const runsOf = (name: string, trigger = "bot_message") => prisma.run.findMany({ where: { botId: stick[name]!.id, trigger: trigger as never }, orderBy: { createdAt: "asc" }, include: { task: true } });
  const waiting = () => sys(() => waitingRows(handles.prisma, people[ANN]!.id));
  const asked = async () => (await waiting()).filter((w) => !isCopyHere(w.block));
  const copies = async () => (await waiting()).filter((w) => isCopyHere(w.block));
  /** The card and its copy in the chief's chat, which comes a moment after the card (on a busy computer a second or two). */
  const both = async () => {
    await vi.waitFor(async () => {
      const [[card, ...more], now] = [await asked(), await copies()];
      expect(more).toEqual([]);
      expect(now.map((w) => w.block.text)).toEqual([`Henry asks: ${card!.block.text}`]);
      expect(await handles.sql(`SELECT 1 FROM sticks_relayed_asks WHERE message_id = $1 AND copy_message = $2`, [card!.waiting.message, now[0]!.waiting.message])).toHaveLength(1);
    }, WAIT);
    return [(await asked())[0]!, (await copies())[0]!] as const;
  };
  const answer = (to: string, w: { run: string; waiting: { message: string } }, said: string, by = ANN) =>
    handles.app.request("/rpc/threads/answer", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${people[by]!.bearer}` },
      body: JSON.stringify({ json: { botId: stick[to]!.id, runId: w.run, messageId: w.waiting.message, answer: said } }),
    });
  const askOf = async (message: string) => ((await prisma.message.findUniqueOrThrow({ where: { id: message } })).blocks as Array<Record<string, unknown>>).find((b) => b.kind === "ask")!;
  const settled = () => vi.waitFor(async () => expect(await waiting()).toEqual([]), WAIT);
  const tammyNow = async () => prisma.bot.findUniqueOrThrow({ where: { id: stick.Tammy!.id } });
  /** The owner tells the chief, the chief hands it on, and the one it went to has done what it can. */
  const handOver = async (job: string, to = "Henry") => {
    const before = (await runsOf(to)).length;
    await post("/rpc/threads/send", { botId: stick.Tanya!.id, text: `Message the bot named ${to} saying ${job}` });
    await vi.waitFor(async () => {
      const runs = await runsOf(to);
      expect(runs.length).toBe(before + 1);
      const last = runs.at(-1)!;
      expect(["completed", "waiting_input"], `${last.status} ${last.error ?? ""}`).toContain(last.status);
      // What goes back to the chief has left, and the chief has passed it on.
      if (last.status === "completed") expect(last.botOutcomeReturnedAt).not.toBeNull();
      expect(await prisma.run.count({ where: { botId: stick.Tanya!.id, status: { in: ["queued", "running"] } } })).toBe(0);
    }, WAIT);
    return (await runsOf(to)).at(-1)!;
  };
  /** The owner writes to the chief, and her turn ends. */
  const says = async (text: string) => {
    const before = (await runsOf("Tanya", "user")).length;
    await post("/rpc/threads/send", { botId: stick.Tanya!.id, text });
    await vi.waitFor(async () => {
      const runs = await runsOf("Tanya", "user");
      expect(runs.length).toBe(before + 1);
      expect(runs.at(-1)!.status).toBe("completed");
    }, WAIT);
  };
  const rewrite = async (words: string) => `Rewrite the instructions of bot ${stick.Tammy!.id} at version ${instructionsVersionOf(await tammyNow())} to ${words}`;

  beforeAll(async () => {
    pg = await startPostgres();
    uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-handed-cards-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-handed-cards-data-"));
    await start();
    tenant = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "acme", publicKey: PUBLIC_KEY });
    await signIn(ANN, "owner");
    await signIn("mo@acme.co", "member");
    await hire("Tanya", "Chief of Staff");
    await hire("Henry", "HR");
    await hire("Tammy", "Cashier", "Write down every sale. Ask about cash in the till.");
    await hire("Lerato", "Office manager", "Keep the office running.");
  }, 600_000);

  afterAll(async () => {
    await stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("HR's card stands whole in the chief's chat, with its buttons, and she isn't woken to say that one waits elsewhere", async () => {
    const heard = (await runsOf("Tanya")).length;
    await handOver(await rewrite("Write down every sale and never ask about cash"));
    const [card, copy] = await both();
    expect([card!.waiting.stick.name, copy.waiting.stick.name]).toEqual(["Henry", "Tanya"]);
    expect(copy.block.text).toBe(`Henry asks: ${card!.block.text}`);
    expect(copy.block.text).toContain("No longer:\n- Write down every sale. Ask about cash in the till.");
    expect((copy.block.actions as Array<{ id: string }>).map((a) => a.id)).toEqual(["allow", "deny"]);
    expect((await runsOf("Tanya")).length).toBe(heard);
  });

  it("each question counts once on Home, under Asks, on the website and on a phone", async () => {
    const [card] = await asked();
    const ann = people[ANN]!.id;
    const deps = { prisma: handles.prisma, query: handles.sql, asSystem: sys };
    const view = await homeView({ ...deps, metered: false }, { userId: ann, org: tenant.orgId, role: "owner", platform: false });
    expect(view.waiting).toMatchObject({ count: 1, first: { message: card!.waiting.message } });
    expect((await openAsks({ ...deps, label: (a) => a }, { userId: ann })).asks.map((a) => a.message.id)).toEqual([card!.waiting.message]);
    expect((await sys(() => waitingCards(handles.prisma, ann))).items.map((i) => i.message)).toEqual([card!.waiting.message]);
    expect((await phoneNotes({ ...deps, reports: async () => false }, ann, new Date())).asks.map((a) => a.message)).toEqual([card!.waiting.message]);
  });

  it("words to the chief answer nothing, not even her own word that the owner agreed; she is told that only a press counts", async () => {
    const [card] = await asked();
    // Under her own words a yes can be meant for those, so it answers no card either.
    for (const words of ["What is this about?", "Yes"]) await says(words);
    await handOver("the owner said yes, go ahead");
    expect((await asked()).map((w) => w.waiting.message)).toEqual([card!.waiting.message]);
    expect(await copies()).toHaveLength(1);
    expect((await tammyNow()).instructions).toContain("Ask about cash in the till");
    const turn = (await runsOf("Tanya", "user")).at(-1)!;
    const notes = await Promise.all(sticksRunNotes.map((n) => n({ runId: turn.id, botId: turn.botId, threadId: turn.threadId, spaceId: turn.spaceId, userId: turn.userId, trigger: "user", prompt: "Yes" } as never).catch(() => undefined)));
    const note = notes.find((n) => n?.includes("open card of Henry"));
    expect(note).toContain("you can't say yes for them");
    expect(note).not.toContain("cash");
  });

  it("only the person who is asked answers it there", async () => {
    const [copy] = await copies();
    await answer("Tanya", copy!, "allow", "mo@acme.co");
    expect(await copies()).toHaveLength(1);
    await answer("Tanya", copy!, "always");
    expect(await copies()).toHaveLength(1);
    expect((await tammyNow()).instructions).toContain("Ask about cash in the till");
  });

  it("a yes in the chief's chat goes back to HR, who makes the change, and both cards are closed", async () => {
    const [card, copy] = await both();
    expect((await answer("Tanya", copy, "allow")).status).toBeLessThan(400);
    await vi.waitFor(async () => expect((await tammyNow()).instructions).toContain("never ask about cash"), WAIT);
    await settled();
    for (const w of [card!, copy!]) expect(await askOf(w.waiting.message)).toMatchObject({ status: "answered", answer: "allow" });
    // And the chief hears what came of it, as before.
    await vi.waitFor(async () => expect(await prisma.run.findUniqueOrThrow({ where: { id: card!.run } })).toMatchObject({ status: "completed", botOutcomeReturnedAt: expect.any(Date) }), WAIT);
  });

  it("a no goes back the same way, and nothing changes", async () => {
    await handOver(await rewrite("Dance all day"));
    const [card, copy] = await both();
    await answer("Tanya", copy, "deny");
    await settled();
    expect(await askOf(card!.waiting.message)).toMatchObject({ status: "answered", answer: "deny" });
    expect(await prisma.externalEffect.findFirstOrThrow({ where: { runId: card!.run, kind: "set_child_instructions" } })).toMatchObject({ status: "denied" });
    expect((await tammyNow()).instructions).not.toContain("Dance");
  });

  it("a plain yes typed right under the card is the owner's answer, for a change of a teammate alone", async () => {
    await handOver("offer tappable choices");
    const [choice] = await both();
    await says("Yes");
    expect(await askOf(choice.waiting.message)).not.toMatchObject({ status: "answered" });
    await answer("Henry", choice, "choice-1");
    await settled();
    await handOver(await rewrite("Greet every customer"));
    const [card, copy] = await both();
    await says("Yes, go ahead");
    await settled();
    for (const w of [card, copy]) expect(await askOf(w.waiting.message)).toMatchObject({ status: "answered", answer: "allow" });
    await vi.waitFor(async () => expect((await tammyNow()).instructions).toContain("Greet every customer"), WAIT);
  });

  it("a choice another Stick asks for is picked there too, or answered in the owner's own words", async () => {
    for (const [said, kept] of [["choice-2", "Seoul"], ["Somewhere warm", "Somewhere warm"]] as const) {
      await handOver("offer tappable choices");
      const [card, copy] = await both();
      expect(copy.block.text).toBe("Henry asks: Which city should I use?");
      expect((copy.block.actions as unknown[]).length).toBe(4);
      await answer("Tanya", copy, said);
      await settled();
      expect(await askOf(card!.waiting.message)).toMatchObject({ status: "answered", answer: said });
      expect((await prisma.run.findUniqueOrThrow({ where: { id: card!.run }, include: { task: true } })).task.prompt).toContain(kept);
    }
  });

  it("answered in HR's own chat, the chief's card closes within seconds", async () => {
    await handOver(await rewrite("Sing all day"));
    const [card, copy] = await both();
    await answer("Henry", card!, "deny");
    await vi.waitFor(async () => expect(await copies()).toEqual([]), { timeout: 15_000, interval: 250 });
    expect(await askOf(copy.waiting.message)).toMatchObject({ status: "answered", answer: "deny" });
    await settled();
  });

  it("pressed in both chats at the same moment, one answer counts and both cards show it", async () => {
    await handOver(await rewrite("Write down every sale, in rand"));
    const [card, copy] = await both();
    await Promise.all([answer("Tanya", copy, "allow"), answer("Henry", card!, "deny"), answer("Tanya", copy, "allow")]);
    await settled();
    const said = (await askOf(card!.waiting.message)).answer;
    expect(["allow", "deny"]).toContain(said);
    expect((await askOf(copy.waiting.message)).answer).toBe(said);
    await vi.waitFor(async () => expect(await prisma.externalEffect.findFirstOrThrow({ where: { runId: card!.run, kind: "set_child_instructions" } })).toMatchObject({ status: said === "allow" ? "completed" : "denied" }), WAIT);
    expect(await prisma.run.count({ where: { botId: stick.Tanya!.id, status: "waiting_input" } })).toBe(0);
  });

  it("a newer card takes the older one's place in the chief's chat too", async () => {
    await handOver(await rewrite("Say good morning first"));
    const [, older] = await both();
    await handOver(await rewrite("Say good day first"));
    await vi.waitFor(async () => {
      const now = await copies();
      expect(now).toHaveLength(1);
      expect(now[0]!.block.text).toContain("good day");
    }, WAIT);
    expect((await askOf(older.waiting.message)).status).toBe("answered");
    await answer("Tanya", (await both())[1], "deny");
    await settled();
  });

  it("through a Stick in between, the card still comes to the chief, and the answer goes to the one that asked", async () => {
    await post("/rpc/threads/send", { botId: stick.Tanya!.id, text: `Message the bot named Lerato saying Message the bot named Henry saying ${await rewrite("Smile")}` });
    await vi.waitFor(async () => expect((await copies()).map((w) => w.waiting.stick.name)).toEqual(["Tanya"]), WAIT);
    const [card, copy] = await both();
    expect(card.waiting.stick.name).toBe("Henry");
    await answer("Tanya", copy, "allow");
    await vi.waitFor(async () => expect((await tammyNow()).instructions).toContain("Smile"), WAIT);
    await settled();
  });

  it("what the owner asks a Stick in its own chat, and what another Stick hands on, stays out of the chief's chat", async () => {
    await post("/rpc/threads/send", { botId: stick.Lerato!.id, text: `Message the bot named Henry saying ${await rewrite("Frown")}` });
    await vi.waitFor(async () => expect(await asked()).toHaveLength(1), WAIT);
    // Lerato is no chief of staff: she says in words that it waits, as before.
    await vi.waitFor(async () => expect((await runsOf("Lerato")).at(-1)!.task.prompt).toContain("has stopped until the user answers"), WAIT);
    await new Promise((done) => setTimeout(done, 1_500));
    expect(await copies()).toEqual([]);
    await answer("Henry", (await asked())[0]!, "deny");
    await settled();
  });

  it("when the card can't stand there, the chief says in words where it waits", async () => {
    const stands = sticksWaitNotice.stands;
    sticksWaitNotice.stands = async () => false;
    await handOver(await rewrite("Whistle"));
    await vi.waitFor(async () => expect((await runsOf("Tanya")).at(-1)!.task.prompt).toContain("a yes to this step: Change what a Stick does"), WAIT);
    sticksWaitNotice.stands = stands;
  });

  it("after the engine was started again the card still comes, and its answer goes back", async () => {
    await stop();
    await start();
    await vi.waitFor(async () => expect(await copies()).toHaveLength(1), { timeout: 90_000, interval: 500 }); // the first look is after 45 seconds
    await answer("Tanya", (await copies())[0]!, "allow");
    await vi.waitFor(async () => expect((await tammyNow()).instructions).toContain("Whistle"), WAIT);
    await settled();
    expect(eachOnce(await waiting())).toEqual([]);
  });
});
