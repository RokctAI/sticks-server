import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { chatsOfToday } from "./credits-low.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { GOALS_TABLE_SQL } from "./keep-going-wiring.js";
import { lastResults } from "./last-results.js";
import { leadSticks } from "./lead-stick.js";
import { PRIVATE_HOURS, type PrivateChat, PrivateChats } from "./private-stick.js";
import { REACTIONS_TABLE_SQL } from "./reactions.js";
import { pulsarFront } from "./pulsar-front.js";
import { openPulsarSession } from "./pulsar-session.js";
import type { NodeEnv } from "./serve.js";
import { sticksWithoutAccount } from "./stick-account-ensure.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// A private chat that deletes itself (agent queue item 1229; Ray 2026-12-29), on the real engine and a real database: one is
// ended by its person and one by the clock. Afterwards no table holds a word of it or its name, and its file is still there.
// The people, the business and the words are made up.
const ORIGIN = "http://127.0.0.1:5173";
const ENGINE_SECRET = "engine-secret-for-tests-" + "private";
const AUTH_SECRET = "auth-secret-for-tests-" + "private-0000-0000";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const WORD = "blueheron";

describe("a private chat that deletes itself, on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let door: ReturnType<typeof pulsarFront>;
  const tenants: Record<string, Tenant> = {};
  const people: Record<string, { id: string; bearer: string }> = {};
  const stick = randomUUID();

  const signIn = async (tenant: string, user: string, role = "owner") => {
    const t = (tenants[tenant] ??= await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: PUBLIC_KEY }));
    const id = engineUserId(t, user);
    const s = await openPulsarSession(handles.sql, { user, role, tenant, guest: false } as never, AUTH_SECRET, new Date(), { orgId: t.orgId, spaceId: t.spaceId, userId: id, userPrefix: t.userPrefix, platform: t.platform });
    people[user] = { id, bearer: s.bearer };
  };
  const call = async (who: string | undefined, path: string, body?: unknown, space?: string) => {
    const res = await door.fetch(
      new Request(`http://engine${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, ...(who ? { authorization: `Bearer ${people[who]!.bearer}` } : {}), ...(space ? { "x-rakazo-space-id": space } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      {} as NodeEnv,
    );
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as any };
  };
  const rpc = (who: string, procedure: string, json: object, space?: string) => call(who, `/rpc/${procedure}`, { json }, space);
  const start = async (who: string, body: object = {}): Promise<PrivateChat> => {
    const res = await call(who, "/internal/private-sticks", body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.chat;
  };
  const list = async (who: string): Promise<PrivateChat[]> => (await call(who, "/internal/private-sticks")).body.chats;
  const gone = (chat: PrivateChat) =>
    vi.waitFor(async () => expect(await handles.sql(`SELECT 1 FROM sticks_private WHERE space_id = $1`, [chat.space])).toEqual([]), { timeout: 60_000, interval: 200 });

  /** The person talks, the Stick answers with a file, and the engine's own tables hold something about it too. */
  const talk = async (who: string, chat: PrivateChat) => {
    const sent = await rpc(who, "threads/send", { botId: chat.id, text: `Attach to the thread the list called ${WORD}.txt that says ${WORD} costs nothing` }, chat.space);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    await vi.waitFor(
      async () => expect((await prisma.run.findMany({ where: { botId: chat.id }, select: { status: true } })).map((r) => r.status)).toEqual(["completed"]),
      { timeout: 60_000, interval: 200 },
    );
    expect((await prisma.artifact.findMany({ where: { botId: chat.id } })).map((f) => f.name.split("/").pop())).toEqual([`${WORD}.txt`]);
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: chat.id } });
    const run = await prisma.run.findFirstOrThrow({ where: { botId: chat.id } });
    const message = await prisma.message.findFirstOrThrow({ where: { threadId: thread.id } });
    await handles.sql(`INSERT INTO sticks_harness_events (kind, stick, thread, run, reason) VALUES ('tool_failure', $1, $2, $3, $4)`, [chat.id, thread.id, run.id, WORD]);
    await handles.sql(GOALS_TABLE_SQL);
    await handles.sql(`INSERT INTO sticks_goals (thread_id, goal) VALUES ($1, $2)`, [thread.id, WORD]);
    await handles.sql(REACTIONS_TABLE_SQL);
    await handles.sql(`INSERT INTO sticks_reactions (event_id, emoji) VALUES ($1, 'x')`, [message.id]);
    await handles.sql(`INSERT INTO sticks_jobs (id, version, name, payload, state) VALUES ($1, '1', 'x', $2::jsonb, 'dead')`, [randomUUID(), JSON.stringify({ threadId: thread.id, text: WORD })]);
    await prisma.artifact.create({
      data: { spaceId: chat.space, botId: chat.id, userId: people[who]!.id, name: "mine.txt", mimeType: "text/plain", size: 1, hash: "h", storageKey: `uploaded-${chat.id}` },
    });
    return { thread: thread.id, run: run.id, message: message.id };
  };
  /** Every table of the database, each row as text: which ones still hold one of these. */
  const holding = async (needles: string[]) => {
    const tables = (await handles.sql(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1`,
    )) as Array<{ name: string }>;
    expect(tables.length).toBeGreaterThan(150);
    const out: string[] = [];
    for (const { name } of tables) {
      const [row] = (await handles.sql(
        `SELECT count(*)::int AS n FROM "${name}" x WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) w WHERE position(lower(w) IN lower(to_jsonb(x)::text)) > 0)`,
        [needles],
      )) as Array<{ n: number }>;
      if (row!.n) out.push(name);
    }
    return out;
  };
  /** What may still name the chat, in ids and numbers only: how much was used and what it cost, and the log of who did what. */
  const NUMBERS = /^(usage_records|sticks_credit_\w+|audit_events|billing_audit_events|artifacts|bot_deletions)$/;

  const nothingLeft = async (chat: PrivateChat, ids: { thread: string; run: string; message: string }) => {
    expect((await holding([chat.space, chat.id, ids.thread, ids.run, ids.message])).filter((t) => !NUMBERS.test(t))).toEqual([]);
    // Its words: only the name of the file that stays.
    expect(await holding([WORD])).toEqual(["artifacts"]);
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-private-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-private-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    door = pulsarFront(handles.app, { query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: {} });
    await signIn("acme", "ann@acme.co");
    await signIn("acme", "cy@acme.co");
    await signIn("acme", "mo@acme.co", "member");
    await signIn("globex", "gugu@globex.co");
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Lebo', 'Chief of Staff', '', '#A97EFE', now(), now())`,
      [stick, tenants.acme!.spaceId, people["ann@acme.co"]!.id],
    );
    await ensureStickSetup(handles.sql, { id: stick, spaceId: tenants.acme!.spaceId, userId: people["ann@acme.co"]!.id });
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("opens for its person only, one at a time, for a day", async () => {
    expect((await call(undefined, "/internal/private-sticks")).status).toBe(401);
    expect((await call(undefined, "/internal/private-sticks", {})).status).toBe(401);
    expect((await call("mo@acme.co", "/internal/private-sticks", {})).status).toBe(403);
    expect((await call("gugu@globex.co", "/internal/private-sticks", { space: tenants.acme!.spaceId })).status).toBe(404);
    expect(await list("ann@acme.co")).toEqual([]);

    const [chat, twice] = await Promise.all([start("ann@acme.co"), start("ann@acme.co")]);
    expect(twice).toEqual(chat);
    expect(await start("ann@acme.co", { space: tenants.acme!.spaceId })).toEqual(chat);
    expect(new Date(chat.ends).getTime() - new Date(chat.started).getTime()).toBe(PRIVATE_HOURS * 3_600_000);
    expect(await list("ann@acme.co")).toEqual([chat]);
    expect(await list("cy@acme.co")).toEqual([]);

    // Another owner of the same business, and of another one, reach neither the chat nor its end.
    for (const who of ["cy@acme.co", "gugu@globex.co"]) {
      expect((await rpc(who, "threads/messages", { botId: chat.id }, chat.space)).status).toBeGreaterThanOrEqual(400);
      expect((await rpc(who, "threads/messages", { botId: chat.id })).status).toBeGreaterThanOrEqual(400);
      expect((await call(who, "/internal/private-sticks/end", { space: chat.space })).status).toBe(403);
    }
    expect((await call("ann@acme.co", "/internal/private-sticks/end", { space: tenants.acme!.spaceId })).status).toBe(400);
  });

  it("stays out of the business's Sticks, its summaries, its regular work and Pulsar", async () => {
    const [chat] = await list("ann@acme.co");
    await talk("ann@acme.co", chat!);
    const mine = (await rpc("ann@acme.co", "bots/list", {})).body;
    expect(JSON.stringify(mine)).toContain(stick);
    expect(JSON.stringify(mine)).not.toContain(chat!.id);
    expect(JSON.stringify(await leadSticks(handles.sql))).not.toContain(chat!.id);
    expect(JSON.stringify(await sticksWithoutAccount(handles.sql))).not.toContain(chat!.id);
    expect(JSON.stringify(await lastResults(handles.sql, people["ann@acme.co"]!.id))).not.toContain(chat!.id);
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: chat!.id } });
    expect(await chatsOfToday(handles.sql, tenants.acme!.orgId, async () => "Africa/Johannesburg")).not.toContain(thread.id);
    expect(await prisma.routine.count({ where: { botId: chat!.id } })).toBe(0);
  });

  it("is gone when its person ends it, and the file it made is theirs alone", async () => {
    const who = "ann@acme.co";
    const [chat] = await list(who);
    const thread = (await prisma.thread.findFirstOrThrow({ where: { botId: chat!.id } })).id;
    const run = (await prisma.run.findFirstOrThrow({ where: { botId: chat!.id } })).id;
    const message = (await prisma.message.findFirstOrThrow({ where: { threadId: thread } })).id;

    expect((await call(who, "/internal/private-sticks/end", { space: chat!.space })).body).toEqual({ ended: true });
    expect(await list(who)).toEqual([]);
    // Closed from that moment on, and its person stays signed in.
    const late = await rpc(who, "threads/messages", { botId: chat!.id }, chat!.space);
    expect([late.status, late.body.json.code]).toEqual([404, "NOT_FOUND"]);
    expect((await rpc(who, "bots/list", {})).status).toBe(200);
    await gone(chat!);
    await nothingLeft(chat!, { thread, run, message });
    expect((await call(who, "/internal/private-sticks/end", { space: chat!.space })).body).toEqual({ ended: true });

    const files = await prisma.artifact.findMany({ where: { spaceId: tenants.acme!.spaceId } });
    expect(files.map((f) => ({ name: f.name.split("/").pop(), bot: f.botId, member: f.memberUserId }))).toEqual([{ name: `${WORD}.txt`, bot: null, member: people[who]!.id }]);
    const shown = async (person: string) => JSON.stringify((await rpc(person, "artifacts/listSpace", { madeByBots: true })).body);
    expect(await shown(who)).toContain(`${WORD}.txt`);
    expect(await shown("cy@acme.co")).not.toContain(`${WORD}.txt`);
    const bytes = await handles.artifacts.get(files[0]!.storageKey, { operationId: "t", traceId: "t", spaceId: tenants.acme!.spaceId, userId: people[who]!.id, signal: new AbortController().signal } as never);
    expect(Buffer.from(bytes as Uint8Array).toString()).toContain(WORD);
    // Its contents moved with it: the chat's own folder holds none.
    expect(await readdir(join(dataDir, "artifacts", chat!.space)).catch(() => [])).toEqual([]);
    expect((await rpc(who, "artifacts/getById", { artifactId: files[0]!.id })).status).toBe(200);
    // The business's own Stick is untouched.
    expect(await prisma.bot.count({ where: { id: stick } })).toBe(1);
    await prisma.artifact.deleteMany({ where: { id: { in: files.map((f) => f.id) } } });
  });

  it("is gone by itself after a day, and not a minute sooner; one that was cut off is finished", async () => {
    const who = "ann@acme.co";
    const chat = await start(who);
    const ids = await talk(who, chat);
    let now = new Date(new Date(chat.ends).getTime() - 60_000);
    let broken = false;
    const clock = new PrivateChats({
      query: handles.sql,
      pause: async () => undefined,
      files: handles.artifacts,
      deleteSpace: (at, space) => (broken ? Promise.reject(new Error("the computer did not answer")) : handles.deleteSpace(at, space)),
      now: () => now,
    });
    expect(await clock.look()).toBe(0);
    expect(await list(who)).toEqual([chat]);

    now = new Date(chat.ends);
    broken = true;
    expect(await clock.look()).toBe(0);
    expect((await rpc(who, "threads/messages", { botId: chat.id }, chat.space)).status).toBe(404);
    // It waits a minute before it is tried again.
    broken = false;
    expect(await clock.look()).toBe(0);
    now = new Date(now.getTime() + 61_000);
    expect(await clock.look()).toBe(1);
    await nothingLeft(chat, ids);
    expect(await readdir(join(dataDir, "artifacts", chat.space)).catch(() => [])).toEqual([]);
    expect(await prisma.artifact.count({ where: { name: { contains: WORD }, memberUserId: people[who]!.id, spaceId: tenants.acme!.spaceId } })).toBe(1);
    await prisma.artifact.deleteMany({ where: { spaceId: tenants.acme!.spaceId } });
  });

  it("goes with the account of its person", async () => {
    const who = "cy@acme.co";
    const chat = await start(who);
    const ids = await talk(who, chat);
    const res = await handles.app.request("/internal/users/leave", {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ site: "acme.usesticks.com", user: who, apps: true }),
    });
    expect(res.status).toBe(200);
    await gone(chat);
    await nothingLeft(chat, ids);
  });
});
