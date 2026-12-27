import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import { clearThread } from "../../../packages/db/src/threads/events.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { forgetChatRest, restMode } from "./chat-rest.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { INSTRUCTION_OFFERS_TABLE_SQL } from "./instruction-offers.js";
import { GOALS_TABLE_SQL } from "./keep-going-wiring.js";
import { NOTICED_TABLE_SQL } from "./noticed.js";
import { createRecordRequest } from "./record-requests.js";
import { ensureStickSetup } from "./stick-setup.js";
import { registerTenant } from "./tenants.js";

// Agent queue item 1098 (c): what our own tables keep of a chat goes with the chat. All made up, on a real Postgres.
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

describe("what is left of a chat that was cleared or deleted (agent queue item 1098)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let at: { spaceId: string; userId: string };

  const stick = async () => {
    const botId = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Sam', 'Works', '', '#A97EFE', now(), now())`,
      [botId, at.spaceId, at.userId],
    );
    await ensureStickSetup(handles.sql, { id: botId, ...at });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId } });
    const say = (seq: number, text: string) => prisma.message.create({ data: { threadId: thread.id, seq, role: "bot", botId, blocks: [{ kind: "text", text }] } });
    const message = await say(1000, "R100, no, R120");
    await prisma.thread.update({ where: { id: thread.id }, data: { nextMessageSeq: 1001 } });
    const of = { botId, threadId: thread.id };
    await handles.sql(`INSERT INTO sticks_message_edits (message_id, thread_id, bot_id, original_blocks, what_changed) VALUES ($1, $2, $3, '[{"kind":"text"}]', 'the price')`, [message.id, thread.id, botId]);
    await handles.sql(`INSERT INTO sticks_goals (thread_id, goal) VALUES ($1, 'Win the tender')`, [thread.id]);
    await handles.sql(`INSERT INTO sticks_noticed (id, bot_id, title) VALUES ($1, $2, 'Your rent is late')`, [randomUUID(), botId]);
    await handles.sql(`INSERT INTO sticks_instruction_offers (id, bot_id, proposed) VALUES ($1, $2, 'Always write to Ann')`, [randomUUID(), botId]);
    const card = await createRecordRequest(handles.sql, {
      thread_id: thread.id, message_id: message.id, stick_id: botId, module: "accounts", action: "create", record: { type: "Sales Invoice", title: "Ann", id: "INV-1", fields: [] },
    });
    await handles.sql(`UPDATE sticks_record_requests SET created_at = now() - interval '2 days' WHERE request_id = $1`, [card.requestId]);
    return of;
  };
  const kept = async ({ botId, threadId }: { botId: string; threadId: string }) => {
    const n = async (sql: string, id: string) => ((await handles.sql(`SELECT count(*)::int AS n FROM ${sql}`, [id])) as Array<{ n: number }>)[0]!.n;
    return {
      edits: await n(`sticks_message_edits WHERE thread_id = $1`, threadId),
      editsWithWords: await n(`sticks_message_edits WHERE thread_id = $1 AND (original_blocks <> '[]'::jsonb OR what_changed <> '')`, threadId),
      goals: await n(`sticks_goals WHERE thread_id = $1`, threadId),
      cards: await n(`sticks_record_requests WHERE thread_id = $1`, threadId),
      noticed: await n(`sticks_noticed WHERE bot_id = $1`, botId),
      offers: await n(`sticks_instruction_offers WHERE bot_id = $1`, botId),
    };
  };
  const ALL = { edits: 1, editsWithWords: 1, goals: 1, cards: 1, noticed: 1, offers: 1 };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-rest-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    dataDir = await mkdtemp(join(tmpdir(), "sticks-rest-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: "http://127.0.0.1:5173", authUrl: "http://127.0.0.1:5173" },
    });
    prisma = asSystem(handles.prisma);
    for (const sql of [GOALS_TABLE_SQL, NOTICED_TABLE_SQL, INSTRUCTION_OFFERS_TABLE_SQL]) await handles.sql(sql);
    const t = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: PUBLIC_KEY });
    at = { spaceId: t.spaceId, userId: "acme/ann@shop.example" };
    await handles.sql(`INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, 'Ann', 'ann@acme.sticks.invalid', false, now(), now())`, [at.userId]);
    // As if this file had been there since last week, so a card of two days ago counts as written after it.
    await forgetChatRest(handles.sql, "new");
    await handles.sql(`UPDATE sticks_chat_rest_start SET since = now() - interval '7 days'`);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("a chat that is there keeps everything; cleared, its words go and the Stick keeps what is its own", async () => {
    const [mine, other] = [await stick(), await stick()];
    expect(await forgetChatRest(handles.sql, "new")).toEqual({});
    expect(await kept(mine)).toEqual(ALL);
    await clearThread(prisma, { spaceId: at.spaceId, threadId: mine.threadId, botId: mine.botId });
    expect(await forgetChatRest(handles.sql, "off")).toEqual({});
    expect(await forgetChatRest(handles.sql, "new")).toEqual({ sticks_message_edits: 1, sticks_goals: 1, sticks_record_requests: 1 });
    // The empty edit stays: how often a Stick corrected itself today is counted by it.
    expect(await kept(mine)).toEqual({ ...ALL, editsWithWords: 0, goals: 0, cards: 0 });
    expect(await kept(other)).toEqual(ALL);
    // A goal set after that is the new chat's.
    await handles.sql(`INSERT INTO sticks_goals (thread_id, goal, updated_at) VALUES ($1, 'A new one', now() + interval '1 second')`, [mine.threadId]);
    expect(await forgetChatRest(handles.sql, "new")).toEqual({});
  });

  it("a Stick that is deleted takes along what it noticed and proposed too", async () => {
    const gone = await stick();
    await prisma.bot.delete({ where: { id: gone.botId } });
    await forgetChatRest(handles.sql, "new");
    expect(await kept(gone)).toEqual({ edits: 1, editsWithWords: 0, goals: 0, cards: 0, noticed: 0, offers: 0 });
  });

  it("what was stored before this existed stays until it is asked for", async () => {
    const old = await stick();
    await prisma.bot.delete({ where: { id: old.botId } });
    await handles.sql(`UPDATE sticks_chat_rest_start SET since = now() + interval '1 hour'`);
    expect(await forgetChatRest(handles.sql, "new")).toEqual({});
    expect(await kept(old)).toEqual(ALL);
    await forgetChatRest(handles.sql, "all");
    expect(await kept(old)).toEqual({ edits: 1, editsWithWords: 0, goals: 0, cards: 0, noticed: 0, offers: 0 });
  });

  it("only the two words switch it", () => {
    expect([{}, { STICKS_CHAT_REST: "" }, { STICKS_CHAT_REST: " ALL " }, { STICKS_CHAT_REST: "off" }, { STICKS_CHAT_REST: "yes" }].map((e) => restMode(e))).toEqual(["new", "new", "all", "off", "new"]);
  });
});
