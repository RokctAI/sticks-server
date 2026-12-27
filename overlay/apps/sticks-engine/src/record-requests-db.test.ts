import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { STICKS_CREDITS_OUT_ERROR } from "../../../packages/core/src/runs/run-error.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { recordCreditPause } from "./pulsar-credits.js";
import { openPulsarSession } from "./pulsar-session.js";
import { answerAndGoOn, type RecordRequest } from "./record-requests.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// A record card on a real Postgres, through the calls a Stick and the app make (queue item 720): Allow starts the Stick
// again in that chat, once; nobody of another business can press it; and an allow given while the credits were used up
// is not lost, the Stick hears it when they renew. Everybody and every number is made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0720";
const AUTH_SECRET = "auth-secret-for-tests-" + "0720-0720-0720";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

describe("an answered record card, on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  const tenants: Record<string, Tenant> = {};
  let ann = "";
  let zola = "";

  const signIn = async (tenant: string, user: string) => {
    const t = tenants[tenant]!;
    return (
      await openPulsarSession(handles.sql, { user, role: "owner", tenant, guest: false }, AUTH_SECRET, new Date(), {
        orgId: t.orgId, spaceId: t.spaceId, userId: engineUserId(t, user), userPrefix: t.userPrefix, platform: t.platform,
      })
    ).bearer;
  };
  /** A Stick of Acme's with the run in which it asks. */
  const newStick = async () => {
    const { spaceId } = tenants.acme!;
    const [bot, userId] = [randomUUID(), engineUserId(tenants.acme!, "ann@acme.co")];
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Naledi', 'Works', '', '#A97EFE', now(), now())`,
      [bot, spaceId, userId],
    );
    await ensureStickSetup(handles.sql, { id: bot, spaceId, userId });
    const thread = (await prisma.thread.findFirstOrThrow({ where: { botId: bot } })).id;
    const run = await pastRun({ spaceId, userId, botId: bot, threadId: thread });
    return { bot, thread, run, userId, spaceId };
  };
  const pastRun = async (ids: { spaceId: string; userId: string; botId: string; threadId: string }, over: { status?: string; error?: string } = {}) => {
    const task = await prisma.task.create({ data: { ...ids, prompt: "Invoice Thabo.", status: "completed" } });
    return (await prisma.run.create({ data: { ...ids, taskId: task.id, trigger: "user", status: "completed", ...over } })).id;
  };
  /** The Stick puts a card in its chat, as its run does it. */
  const card = async (s: { bot: string; thread: string; run: string }, title: string) => {
    const record = { type: "Sales Invoice", id: "SINV-7", title, fields: [{ label: "Customer", value: "Thabo Dube" }], total: "R 115.00" };
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ stick_id: s.bot, thread_id: s.thread, run_id: s.run, someone_else: false, tool: "ask_to_confirm_record", args: { module: "selling", action: "submit", record } }),
    });
    expect(res.status).toBe(200);
    const { result } = (await res.json()) as { result: { request: RecordRequest; next: string } };
    expect(result.next).toContain("started again in this chat");
    return result.request.requestId;
  };
  const press = async (requestId: string, decision: string, bearer?: string) =>
    (
      await handles.app.request("/internal/record-requests/answer", {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
        body: JSON.stringify({ requestId, decision }),
      })
    ).status;
  /** What was started in the chat since, in order: for whom, and with which words. */
  const started = async (thread: string) =>
    (await prisma.run.findMany({ where: { threadId: thread, trigger: "follow_up" }, orderBy: { createdAt: "asc" }, include: { task: true } })).map((r) => ({
      id: r.id, bot: r.botId, user: r.userId, words: r.task.prompt,
    }));

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-record-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-record-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    for (const tenant of ["acme", "globex"]) {
      tenants[tenant] = await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: PUBLIC_KEY });
    }
    [ann, zola] = [await signIn("acme", "ann@acme.co"), await signIn("globex", "zola@globex.co")];
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("Allow starts the Stick in its chat, for the person whose chat it is, and only once", async () => {
    const s = await newStick();
    const id = await card(s, "Invoice for Thabo");
    expect(await started(s.thread)).toEqual([]);
    expect(await press(id, "allow", ann)).toBe(200);
    expect(await press(id, "allow", ann)).toBe(200);
    expect(await started(s.thread)).toEqual([{ id: expect.any(String), bot: s.bot, user: s.userId, words: expect.stringContaining('submit this record: Sales Invoice "Invoice for Thabo" (SINV-7)') }]);
  });

  it("Decline starts nothing", async () => {
    const s = await newStick();
    expect(await press(await card(s, "Invoice for Thabo"), "decline", ann)).toBe(200);
    expect(await started(s.thread)).toEqual([]);
  });

  it("nobody signed out or of another business can press it", async () => {
    const s = await newStick();
    const id = await card(s, "Invoice for Thabo");
    expect(await press(id, "allow")).toBe(401);
    expect(await press(id, "allow", zola)).toBe(401);
    expect(await started(s.thread)).toEqual([]);
    expect(await press(id, "allow", ann)).toBe(200);
    expect(await started(s.thread)).toHaveLength(1);
  });

  it("when nothing can start, the card is open again", async () => {
    const s = await newStick();
    const id = await card(s, "Invoice for Thabo");
    await expect(answerAndGoOn(handles.sql, async () => undefined, id, "allow", s.userId)).rejects.toMatchObject({ status: 503 });
    expect(await press(id, "allow", ann)).toBe(200);
    expect(await started(s.thread)).toHaveLength(1);
  });

  it("a card from before this release, without its Stick's name, works too", async () => {
    const s = await newStick();
    const id = await card(s, "Invoice for Thabo");
    await handles.sql(`UPDATE sticks_record_requests SET bot_id = NULL WHERE request_id = $1`, [id]);
    expect(await press(id, "allow", ann)).toBe(200);
    expect(await started(s.thread)).toEqual([expect.objectContaining({ bot: s.bot })]);
  });

  it("an allow that found the credits used up is said again when they renew, and only that one", async () => {
    const s = await newStick();
    const ids = { spaceId: s.spaceId, userId: s.userId, botId: s.bot, threadId: s.thread };
    const refused = await card(s, "Invoice for Thabo");
    const done = await card(s, "Invoice for Lerato");
    for (const id of [refused, done]) expect(await press(id, "allow", ann)).toBe(200);
    // The first one's run was refused credits, the second one's went through.
    const run = await pastRun(ids, { status: "failed", error: STICKS_CREDITS_OUT_ERROR });
    await handles.sql(`UPDATE sticks_record_requests SET run_id = $2 WHERE request_id = $1`, [refused, run]);
    await handles.sql(`UPDATE sticks_record_requests SET run_id = $2 WHERE request_id = $1`, [done, await pastRun(ids)]);
    const renew = async () => {
      await recordCreditPause(handles.sql, s.bot, "tenant_credits_exhausted", { runId: run, threadId: s.thread, spaceId: s.spaceId, userId: s.userId });
      const res = await handles.app.request("/internal/credits/renewed", {
        method: "POST", headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" }, body: JSON.stringify({ scope: "cycle", site: "acme.usesticks.com" }),
      });
      expect(await res.json()).toEqual({ woken: [s.bot] });
      return (await started(s.thread)).at(-1)!;
    };
    const first = await renew();
    expect(first.words).toMatch(/^Credits have renewed\. Carry on where you stopped\.\n\nThe person pressed Allow/);
    expect(first.words).toContain("Invoice for Thabo");
    expect(first.words).not.toContain("Invoice for Lerato");
    // It goes on in that run now: the next renewal doesn't say it again.
    expect((await renew()).words).toBe("Credits have renewed. Carry on where you stopped.");
  });
});
