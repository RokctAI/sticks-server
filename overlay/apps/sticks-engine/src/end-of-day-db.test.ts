import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runContinueJob } from "../../../packages/adapter-kit/src/index.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { clearThread } from "../../../packages/db/src/threads/events.ts";
import { createThreadMessageInTransaction } from "../../../packages/db/src/threads/messages.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { dayIn } from "./day-limit.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// A Stick starts the day from a summary, and the person keeps the whole chat (Ray 2026-12-27), on a real Postgres and through
// the engine's own turns. Only the model is a stand-in: what it is given is what the tests look at. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential.
const AUTH_SECRET = "auth-secret-for-tests-" + "night-night-night";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Asked = { threadId: string; prompt: string; instructions: string; usageOperationKind?: string; history: Array<{ role: string; content: string }>; tools: Array<{ name: string }> };

describe("each Stick starts the day from a summary of its chat", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  const tenants: Record<string, Tenant> = {};
  const bearer: Record<string, string> = {};
  const sticks: Record<string, { id: string; threadId: string; spaceId: string; userId: string; tenant: string }> = {};
  const summaries: Asked[] = [];
  const turns: Asked[] = [];

  /** Tomorrow's midnight in Johannesburg: everything that is said while the test runs is of the day that ends there. */
  const MIDNIGHT = dayIn("Africa/Johannesburg", new Date(Date.now() + 24 * HOUR)).start.getTime();
  const at = (ms: number) => new Date(MIDNIGHT + ms);

  const hire = async (tenant: string, name: string) => {
    const id = randomUUID();
    const t = tenants[tenant]!;
    const userId = engineUserId(t, `boss@${tenant}.co`);
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'Works', '', '#A97EFE', now(), now())`,
      [id, t.spaceId, userId, name],
    );
    await ensureStickSetup(handles.sql, { id, spaceId: t.spaceId, userId });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: id } });
    sticks[name] = { id, threadId: thread.id, spaceId: t.spaceId, userId, tenant };
  };
  const say = async (stick: string, text: string, when: Date, role: "user" | "bot" = "user") => {
    const { id, threadId, userId } = sticks[stick]!;
    const m = await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx as never, { threadId, role, ...(role === "user" ? { authorUserId: userId } : { botId: id }), blocks: [{ kind: "text", text }] } as never),
    );
    await prisma.message.update({ where: { id: m.id }, data: { createdAt: when } });
    return m.id;
  };
  const chat = (stick: string) =>
    prisma.thread.findUniqueOrThrow({ where: { id: sticks[stick]!.threadId }, select: { nextMessageSeq: true, historyCompactedUpToSeq: true, historyCompactionSummary: true } });
  const closed = async (stick: string) => (await chat(stick)).historyCompactionSummary !== null;
  const run = async (stick: string, status: string, more: { trigger?: string; routineId?: string; delegatedFromRunId?: string; threadId?: string } = {}) => {
    const { id: botId, threadId, spaceId, userId } = sticks[stick]!;
    const of = { spaceId, botId, threadId, userId, status };
    const task = await prisma.task.create({ data: { ...of, prompt: "test" } });
    // A lease far ahead, so that nothing picks a made-up run up.
    return prisma.run.create({ data: { ...of, trigger: "user", taskId: task.id, leaseExpiresAt: new Date(Date.now() + 24 * HOUR), ...more } });
  };
  const rpc = async <T,>(tenant: string, path: string, json: unknown): Promise<T> => {
    const res = await handles.app.request(`/rpc/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${bearer[tenant]!}` },
      body: JSON.stringify({ json }),
    });
    expect(res.status, await res.clone().text()).toBeLessThan(400);
    return ((await res.json()) as { json: T }).json;
  };
  const read = (a: Asked) => a.history.map((h) => h.content).join("\n");

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-night-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), "engine-secret-for-tests-night");
    dataDir = await mkdtemp(join(tmpdir(), "sticks-night-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    // The model behind the summary is a stand-in; upstream's scripted one answers the turns, and both are listened to.
    const executor = handles.executor as unknown as Record<string, unknown>;
    executor.resolveModel = async () => ({ provider: "stand-in", id: "m" });
    const runtime = handles.runtime as unknown as Record<string, unknown>;
    const described = handles.runtime.describe();
    runtime.describe = () => ({ ...described, capabilities: { ...described.capabilities, compaction: true } });
    const scripted = handles.runtime.run.bind(handles.runtime);
    runtime.run = async function* (req: Asked, context: unknown) {
      if (req.usageOperationKind !== "compaction") {
        turns.push(req);
        yield* scripted(req as never, context as never);
        return;
      }
      summaries.push(req);
      yield { type: "done", text: `Still open: the quote for Naledi, promised for the next day. (${summaries.length})` };
    };
    for (const tenant of ["acme", "lagos"]) {
      const t = await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: PUBLIC_KEY });
      tenants[tenant] = t;
      const user = `boss@${tenant}.co`;
      bearer[tenant] = (
        await openPulsarSession(handles.sql, { user, role: "owner", tenant, guest: false }, AUTH_SECRET, new Date(), {
          orgId: t.orgId, spaceId: t.spaceId, userId: engineUserId(t, user), userPrefix: t.userPrefix, platform: t.platform,
        })
      ).bearer;
    }
    await handles.sql(`INSERT INTO sticks_company_hours (org_id, hours, source) VALUES ($1, '{"tz":"Africa/Lagos"}'::jsonb, 'test') ON CONFLICT (org_id) DO UPDATE SET hours = EXCLUDED.hours`, [tenants.lagos!.orgId]);
    for (const [tenant, name] of [["acme", "Mandy"], ["lagos", "Bola"]] as const) {
      await hire(tenant, name);
      await say(name, "The quote for Naledi is R4 500", at(-5 * HOUR));
      await say(name, "I'll send it tomorrow at nine", at(-5 * HOUR + MINUTE), "bot");
    }
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("in the night of each business's own clock, with what was said after midnight left out", async () => {
    await say("Mandy", "I can't sleep, is it raining?", at(10 * MINUTE));
    expect(await handles.nightLook!(at(-HOUR))).toEqual({ summarised: 0, held: 0, failed: [] });
    // Half past twelve in Johannesburg is half past eleven the evening before in Lagos.
    expect((await handles.nightLook!(at(45 * MINUTE))).failed).toEqual([]);
    expect([await closed("Mandy"), await closed("Bola")]).toEqual([true, false]);
    expect((await handles.nightLook!(at(HOUR + 30 * MINUTE))).failed).toEqual([]);
    expect(await closed("Bola")).toBe(true);
    // Once each, and the message of today is still read word for word.
    expect(summaries.map((s) => s.threadId)).toEqual([sticks.Mandy!.threadId, sticks.Bola!.threadId]);
    const { nextMessageSeq, historyCompactedUpToSeq } = await chat("Mandy");
    expect(nextMessageSeq - 1 - historyCompactedUpToSeq!).toBe(1);
    expect(summaries[0]!.prompt).not.toContain("raining");
  });

  it("the summary is told what to keep, and when each message was sent on that business's clock", () => {
    for (const s of summaries) expect(s.instructions).toContain("Still open");
    expect(summaries[0]!.prompt).toMatch(/\[\w{3},? \d+ \w+ \d{4},? 19:00\] .*The quote for Naledi is R4 500/);
    expect(summaries[1]!.prompt).toMatch(/\[\w{3},? \d+ \w+ \d{4},? 18:00\] .*The quote for Naledi is R4 500/);
  });

  it("the next morning the Stick has the summary and not the words, can look them up, and the person still sees them all", async () => {
    await rpc("lagos", "threads/send", { botId: sticks.Bola!.id, text: "Good morning" });
    await vi.waitFor(async () => expect(await prisma.run.count({ where: { botId: sticks.Bola!.id, trigger: "user", status: "completed" } })).toBe(1), { timeout: 60_000, interval: 250 });
    const turn = turns.find((t) => t.threadId === sticks.Bola!.threadId)!;
    expect(read(turn)).toContain("Still open: the quote for Naledi");
    expect(read(turn)).not.toContain("R4 500");
    const tools = turn.tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["search_history", "read_history"]));
    const seen = JSON.stringify(await rpc("lagos", "threads/messages", { botId: sticks.Bola!.id }));
    for (const words of ["The quote for Naledi is R4 500", "I'll send it tomorrow at nine", "Good morning"]) expect(seen).toContain(words);
    expect(seen).not.toContain("Still open:");
  }, 90_000);

  it("a routine, which is never given a summary, still reads what the owner said yesterday", async () => {
    const { id: botId, threadId, spaceId, userId } = sticks.Bola!;
    const of = { spaceId, botId, threadId, userId };
    for (const inChat of [false, true]) {
      const routine = await prisma.routine.create({ data: { ...of, name: `Brief ${inChat}`, prompt: "Say what is open today", crons: [], inChat } });
      const task = await prisma.task.create({ data: { ...of, prompt: "Say what is open today", status: "queued" } });
      const r = await prisma.run.create({ data: { ...of, taskId: task.id, routineId: routine.id, trigger: "routine", status: "queued" } });
      const before = turns.length;
      await handles.jobs.enqueue(runContinueJob(r.id));
      await vi.waitFor(async () => expect((await prisma.run.findUniqueOrThrow({ where: { id: r.id } })).status).toBe("completed"), { timeout: 60_000, interval: 250 });
      expect(read(turns[before]!)).toContain("The quote for Naledi is R4 500");
    }
  }, 150_000);

  it("a chat waits while its Stick or a helper is at work, or a question or an approval is open", async () => {
    await hire("acme", "Sipho");
    await say("Sipho", "Work on the price list", at(-2 * HOUR));
    const later = at(4 * HOUR);
    const helper = await prisma.thread.findUniqueOrThrow({ where: { id: sticks.Bola!.threadId } });
    const asker = await run("Sipho", "completed");
    for (const held of [{ status: "queued" }, { status: "running" }, { status: "waiting_input" }, { status: "waiting_takeover" }, { status: "running", trigger: "helper", delegatedFromRunId: asker.id, threadId: helper.id }]) {
      const { status, ...more } = held;
      const r = await run("Sipho", status, more);
      // A run that is due is picked up by nobody here: it is put away again right after the look.
      expect((await handles.nightLook!(later)).held, JSON.stringify(held)).toBe(1);
      expect(await closed("Sipho")).toBe(false);
      await prisma.run.update({ where: { id: r.id }, data: { status: "completed" } });
    }
    // A card of a Stick that is stuck is a question too; a tender that the engine offers by itself isn't.
    const stuck = await run("Sipho", "waiting_input", { trigger: "routine" });
    await handles.sql(`INSERT INTO sticks_stuck_cards (run_id, message_id, bot_id, thread_id, space_id, user_id, tool, step) VALUES ($1, 'm', $2, $3, $4, $5, 't', 's')`, [stuck.id, sticks.Sipho!.id, sticks.Sipho!.threadId, sticks.Sipho!.spaceId, sticks.Sipho!.userId]);
    expect((await handles.nightLook!(later)).held).toBe(1);
    await prisma.run.update({ where: { id: stuck.id }, data: { status: "completed" } });
    await run("Sipho", "waiting_input", { trigger: "routine" });
    expect(await handles.nightLook!(later)).toMatchObject({ held: 0, failed: [] });
    expect(await closed("Sipho")).toBe(true);
  });

  it("a person who writes at that hour isn't disturbed; a question nobody answers holds a chat for three days", async () => {
    await hire("acme", "Lerato");
    await say("Lerato", "Which one is cheaper?", at(-10 * MINUTE));
    expect(await handles.nightLook!(at(15 * MINUTE))).toMatchObject({ held: 1 });
    expect(await closed("Lerato")).toBe(false);
    const open = await run("Lerato", "waiting_input");
    expect(await handles.nightLook!(at(5 * HOUR))).toMatchObject({ held: 1 });
    await handles.sql(`UPDATE runs SET "updatedAt" = "updatedAt" - interval '3 days' WHERE id = $1`, [open.id]);
    expect(await handles.nightLook!(at(5 * HOUR))).toMatchObject({ held: 0, summarised: 1 });
    expect(await closed("Lerato")).toBe(true);
  });

  it("a chat that was cleared stays empty: nothing of it is summarised again", async () => {
    const { id: botId, threadId, spaceId } = sticks.Sipho!;
    await prisma.run.updateMany({ where: { threadId }, data: { status: "completed" } });
    await clearThread(prisma, { spaceId, threadId, botId });
    const before = summaries.length;
    await handles.nightLook!(at(24 * HOUR + 2 * HOUR));
    expect(summaries.slice(before).map((s) => s.threadId)).not.toContain(threadId);
    expect(await closed("Sipho")).toBe(false);
  });
});
