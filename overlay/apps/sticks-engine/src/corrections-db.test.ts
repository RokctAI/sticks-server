import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { Corrections, type CorrectionsReport, type CorrectionWords, WORDS_DAYS } from "./corrections.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { recordHarnessEvent } from "./harness.js";
import { numberGuardPrompt } from "./number-guard.js";

// Ray 2026-12-26: "Can't we know each time it correct itself?" On a real Postgres, with the engine's own runs, chats and
// costs: what is counted, that no words and no figures are kept, and whose words are kept for 30 days.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1097";

describe("a Stick's corrections on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let cookie = "";
  let ids = { userId: "", spaceId: "", botId: "", threadId: "" };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-corrections-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-corrections-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `credit-${Date.now()}@sticks.test`, password: "test-password-123", name: "Credit tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
    const res = await handles.app.request("/rpc/bots/create", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ json: { name: "Books", title: "Books", description: "", instructions: "" } }),
    });
    const bot = ((await res.json()) as { json: { id: string } }).json;
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: bot.id }, orderBy: { createdAt: "asc" } });
    ids = { botId: bot.id, threadId: thread.id, userId: thread.userId, spaceId: thread.spaceId };
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  type Report = CorrectionsReport & { words?: CorrectionWords[] };
  const get = async (query = "", secret = ENGINE_SECRET) => {
    const res = await handles.app.request(`/internal/corrections?days=7${query}`, { headers: { authorization: `Bearer ${secret}` } });
    return { status: res.status, body: (await res.json()) as Report };
  };
  const corrections = (owner: boolean) =>
    new Corrections({
      query: handles.sql, prisma: handles.prisma, record: (e) => recordHarnessEvent(handles.sql, e), secret: ENGINE_SECRET,
      isOwner: () => owner, asSystem: (fn) => runAsSystem("corrections test", fn),
    });
  let seq = 1000;
  const say = async (runId: string, text: string, more: Record<string, unknown> = {}) =>
    prisma.message.create({ data: { threadId: ids.threadId, role: "bot", botId: ids.botId, runId, seq: (seq += 1), blocks: [{ kind: "text", text, ...more }] as never } });
  const run = async (prompt = "What is the total?") => {
    const task = await prisma.task.create({ data: { ...ids, prompt, status: "completed" } });
    const made = await prisma.run.create({ data: { ...ids, taskId: task.id, status: "completed", trigger: prompt.startsWith("[") ? "follow_up" : "user", startedAt: new Date() } });
    return { runId: made.id, ...ids, outcome: "completed" };
  };
  const cost = (runId: string, usd: number, at: Date) =>
    prisma.usageRecord.create({ data: { spaceId: ids.spaceId, userId: ids.userId, botId: ids.botId, runId, provider: "p", model: "m", costUsd: usd, createdAt: at } });
  const events = async () => (await handles.sql(`SELECT kind, reason, role, detail FROM sticks_harness_events WHERE stick = $1 ORDER BY id`, [ids.botId])) as Array<{ kind: string; reason: string; detail: Record<string, unknown> }>;

  it("counts a reply that was sent back, with only the second try's cost, and keeps no words of a customer", async () => {
    const e = await run();
    const at = new Date(Date.now() - 60_000);
    await cost(e.runId, 0.05, at);
    await cost(e.runId, 0.02, new Date(at.getTime() + 5_000));
    const mended = { at, kinds: ["figure" as const, "tool" as const], right: true, first: "It is R57,310, says tenders_plan.", second: "It is R61,222." };
    await corrections(false).mended(e, mended);
    expect(await events()).toEqual([{ kind: "draft_check", reason: "figure,tool", role: "Other", detail: { kinds: ["figure", "tool"], right: true, cost_micros: 20_000 } }]);
    const all = JSON.stringify(await get("&words=1"));
    for (const word of ["57310", "57,310", "tenders_plan", "61,222"]) expect(all).not.toContain(word);
    // In the platform owner's own chat both are kept, and are read only when asked for.
    await corrections(true).mended(e, mended);
    expect((await get()).body.words).toBeUndefined();
    expect((await get("&words=1")).body.words).toMatchObject([{ stick: "Books", kinds: ["A figure with nothing behind it", "The name of a tool shown"], first: mended.first, right: mended.second }]);
    expect(JSON.stringify(await handles.sql(`SELECT * FROM sticks_correction_words`))).not.toContain("57,310");
  });

  it("writes how the look after a reply ended, once: a fault put right, or nothing wrong", async () => {
    const c = corrections(true);
    const guard = (n: string) => numberGuardPrompt({ inReply: [n] });
    const before = (await get()).body;
    const sent = () => recordHarnessEvent(handles.sql, { kind: "number_guard", stick: ids.botId, thread: ids.threadId, reason: "figure", detail: { kinds: ["figure"] } });
    await sent();
    const fine = await run(guard("10"));
    await cost(fine.runId, 0.01, new Date());
    await c.finished(fine);
    expect((await events()).at(-1)).toMatchObject({ kind: "number_guard", detail: { right: true, fault: false, cost_micros: 10_000 } });
    await sent();
    const wrong = await run(guard("57310"));
    const reply = await say(wrong.runId, "It is R61,222.\n\n_Edited: the total_", { originalText: "It is R57,310." });
    await handles.sql(`INSERT INTO sticks_message_edits (message_id, thread_id, bot_id, original_blocks, what_changed) VALUES ($1, $2, $3, '[]', 'the total')`, [reply.id, ids.threadId, ids.botId]);
    await c.finished(wrong);
    expect((await events()).at(-1)).toMatchObject({ kind: "number_guard", detail: { right: true, fault: true } });
    const now = (await get("&words=1")).body;
    expect([now.total - before.total, now.needless - before.needless]).toEqual([1, 1]);
    expect(now.words![0]).toMatchObject({ first: "It is R57,310.", right: "It is R61,222." });
  });

  it("counts an answer the Stick changed by itself, and nothing for an ordinary reply", async () => {
    const c = corrections(false);
    const n = (await events()).length;
    const plain = await run();
    await say(plain.runId, "It is R1,000.");
    await c.finished(plain);
    expect((await events()).length).toBe(n);
    const again = await run();
    await say(again.runId, "**Corrected:** it is R2,000.");
    await c.finished(again);
    expect((await events()).slice(n)).toMatchObject([{ kind: "own_correction", reason: "sent" }]);
  });

  it("offers the tool three times a day, and always to a person who points out a mistake (Ray 2026-12-27)", async () => {
    const c = corrections(false);
    const offered = async (runId: string) => {
      const q = new URLSearchParams({ stick: ids.botId, run: runId, someone_else: "0" });
      const res = await handles.app.request(`/internal/stick-tools/hidden?${q}`, { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
      return !((await res.json()) as { hidden: string[] }).hidden.includes("correct_last_reply");
    };
    const change = async (prompt: string) => {
      const answer = await run("What is the total for this month? Please send it.");
      const reply = await say(answer.runId, "It is R61,222.\n\n_Edited: the total_", { originalText: "It is R57,310." });
      const e = await run(prompt);
      await handles.sql(`INSERT INTO sticks_message_edits (message_id, thread_id, bot_id, original_blocks, what_changed) VALUES ($1, $2, $3, '[]', 'the total')`, [reply.id, ids.threadId, ids.botId]);
      await c.finished(e);
      return answer.runId;
    };
    await handles.sql(`DELETE FROM sticks_message_edits WHERE bot_id = $1`, [ids.botId]);
    const quiet = await run("Please send me the list of invoices for this week.");
    // Corrected because the person said so: it doesn't count.
    for (let i = 0; i < 4; i += 1) await change("That's wrong, look at the invoices.");
    expect(await offered(quiet.runId)).toBe(true);
    // The run that wrote the wrong answer is what tells the model.
    const wrote = await change("Please send me the list of invoices for this week.");
    expect((await events()).at(-1)).toMatchObject({ kind: "own_correction", detail: { asked: false, answer_run: wrote } });
    await change("Please send me the list of invoices for this week.");
    expect(await offered(quiet.runId)).toBe(true);
    await change("[Automated message from Sticks] Go on.");
    expect(await offered(quiet.runId)).toBe(false);
    expect(await offered("")).toBe(false);
    expect(await offered((await run("That is not right")).runId)).toBe(true);
    // The next day it starts again.
    await handles.sql(`UPDATE sticks_message_edits SET edited_at = edited_at - interval '25 hours' WHERE bot_id = $1`, [ids.botId]);
    expect(await offered(quiet.runId)).toBe(true);
  });

  it("says which model wrote the answers that were put right, from the usage records", async () => {
    const answered = await run();
    await prisma.usageRecord.create({ data: { spaceId: ids.spaceId, userId: ids.userId, botId: ids.botId, runId: answered.runId, provider: "p", model: "vendor/small-1", costUsd: 0.01 } });
    // What the engine itself asked a model for in that run is no answer.
    await prisma.usageRecord.create({ data: { spaceId: ids.spaceId, userId: ids.userId, botId: ids.botId, runId: answered.runId, provider: "p", model: "helper-9", costUsd: 0.01, operationKind: "title", createdAt: new Date(Date.now() + 1000) } });
    await corrections(false).mended(answered, { at: new Date(), kinds: ["tool"], right: true, first: "a", second: "b" });
    const { body } = await get();
    expect(body.models.find((m) => m.model === "small-1")).toEqual({ model: "small-1", answers: 1, count: 1, share: 100 });
    expect(JSON.stringify(body)).not.toContain("helper-9");
    expect(body.kinds.find((k) => k.kind === "tool")!.models).toContainEqual({ model: "small-1", count: 1 });
  });

  it("drops the words after 30 days, and answers only the engine secret", async () => {
    await handles.sql(`UPDATE sticks_correction_words SET at = now() - interval '${WORDS_DAYS} days' - interval '1 hour'`);
    expect((await get("&words=1")).body.words).toEqual([]);
    expect(await handles.sql(`SELECT 1 FROM sticks_correction_words`)).toEqual([]);
    expect((await get("", "nobody")).status).toBe(401);
  });
});
