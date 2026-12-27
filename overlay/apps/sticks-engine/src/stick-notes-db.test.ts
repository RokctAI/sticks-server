import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { MarkdownMemoryStore } from "../../../packages/memory/src/index.ts";
import { BOARD_REPORTS_PATH, BRIEF_FOR_BOARD_PATH, type Lead } from "./board-notes.js";
import { BOARD_CALLS_PATH, BOARDS_COST_SQL, BOARDS_TABLE_SQL, type BoardDeps, boardsPass, MINUTES_PATH, PROXY_REPORT_PATH } from "./boards.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { collectOffers, OFFER_PATH } from "./instruction-offers.js";
import { collectNoticed, NOTICED_PATH } from "./noticed.js";
import { clearNote, prismaStickNotes, type StickNotes } from "./stick-notes.js";
import { repairScrambled } from "./stick-notes-repair.js";

// Queue item 338 on a real Postgres with the engine's own tables, routes and login: a note that a Stick saves with its
// memory tool is encrypted, and still becomes a readable card, brief, set of minutes and report.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0338";
const SCRAMBLED = /^rkz1:/;
const MINUTE = 60_000;

describe("what Sticks write to their notes, on a real database (queue item 338)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let notes: StickNotes;
  let cookie = "";
  let chief: Lead;
  let writer: Lead;
  let sales: Lead;
  const unreadable: string[] = [];

  const system = <T>(fn: () => Promise<T>) => runAsSystem("test", fn);
  const rpc = async <T>(procedure: string, json: unknown): Promise<T> => {
    const res = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ json }),
    });
    const parsed = (await res.json()) as { json?: T; error?: { message?: string } };
    if (res.status >= 400 || parsed.error) throw new Error(`${procedure} ${res.status}: ${parsed.error?.message ?? ""}`);
    return parsed.json as T;
  };
  const asOwner = async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await handles.app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as T;
  };
  const make = async (name: string, description: string): Promise<Lead> => {
    const { id } = await rpc<{ id: string }>("bots/create", { name, title: name, description, instructions: "" });
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id } });
    return { id, spaceId: bot.spaceId, userId: bot.userId };
  };
  /** What the database holds, as plain SQL reads it. */
  const stored = async (stick: Lead, path: string): Promise<string> =>
    ((await handles.sql(`SELECT content FROM memory_documents WHERE "botId" = $1 AND path = $2`, [stick.id, path])) as Array<{ content: string }>)[0]?.content ?? "";
  /** Saves a note with the memory tool's own store, as a Stick does. Returns what the database holds. */
  const save = async (stick: Lead, path: string, content: string): Promise<string> => {
    await system(() =>
      new MarkdownMemoryStore(handles.prisma).commit(
        { scope: "bot", botId: stick.id, path, content },
        { operationId: randomUUID(), traceId: randomUUID(), spaceId: stick.spaceId, userId: stick.userId, botId: stick.id, signal: new AbortController().signal },
      ),
    );
    const raw = await stored(stick, path);
    expect(raw).toMatch(SCRAMBLED);
    return raw;
  };
  const offerOf = async (stick: Lead) => (await asOwner<{ offer: { id: string; proposed: string } | null }>(`/internal/instruction-offers?bot=${stick.id}`)).offer;
  const noticed = async () => (await asOwner<{ items: Array<{ botId: string; title: string; why: string }> }>("/internal/noticed")).items;
  const instructionsOf = async (stick: Lead) => (await prisma.bot.findUniqueOrThrow({ where: { id: stick.id } })).instructions;

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-notes-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-notes-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    notes = prismaStickNotes(handles.prisma, system, (bot, path) => void unreadable.push(`${bot}:${path}`));
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `notes-${Date.now()}@sticks.test`, password: "test-password-123", name: "Notes tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
    chief = await make("Naledi", "Chief of staff");
    writer = await make("Thandi", "Content writer");
    sales = await make("Sipho", "Sales");
    const org = (await handles.sql(`SELECT "organizationId" AS id FROM spaces WHERE id = $1`, [chief.spaceId])) as Array<{ id: string }>;
    await handles.sql(`INSERT INTO sticks_tenants (tenant, site, org_id, space_id, public_key, user_prefix) VALUES ('acme', 'acme.usesticks.com', $1, $2, 'test', 'acme')`, [org[0]!.id, chief.spaceId]);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    if (secrets) await rm(secrets, { recursive: true, force: true });
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("an instructions note becomes a readable card, and Update saves those words", async () => {
    await save(writer, OFFER_PATH, "You only write. You never draw.");
    await collectOffers(handles.sql, notes);
    const offer = (await offerOf(writer))!;
    expect(offer.proposed).toBe("You only write. You never draw.");
    expect(await stored(writer, OFFER_PATH)).toBe("");
    expect(await asOwner("/internal/instruction-offers/answer", { id: offer.id, decision: "update" })).toEqual({ ok: true, saved: true });
    expect(await instructionsOf(writer)).toContain("You only write. You never draw.");
  });

  it("a noticed note becomes readable items, one per line", async () => {
    await save(sales, NOTICED_PATH, "- Resend the label quote | your 10 Dec request bounced\n- Call Mandy back");
    await collectNoticed(handles.sql, notes);
    expect((await noticed()).map((i) => [i.title, i.why]).sort()).toEqual([["Call Mandy back", ""], ["Resend the label quote", "your 10 Dec request bounced"]]);
    expect(await stored(sales, NOTICED_PATH)).toBe("");
    await handles.sql(`DELETE FROM sticks_noticed`);
  });

  it("a note our own SQL wrote reads the same way, and one written again after it was read is not emptied", async () => {
    await handles.sql(`UPDATE memory_documents SET content = '- Plain' WHERE "botId" = $1 AND path = $2`, [sales.id, NOTICED_PATH]);
    const [read] = await notes.written(NOTICED_PATH);
    expect(read).toMatchObject({ botId: sales.id, content: "- Plain" });
    expect(await notes.read(sales.id, NOTICED_PATH)).toBe("- Plain");
    await save(sales, NOTICED_PATH, "- Newer");
    await clearNote(handles.sql, read!, new Date());
    expect(await notes.read(sales.id, NOTICED_PATH)).toBe("- Newer");
    expect(await notes.read(sales.id, "nothing.md")).toBe("");
  });

  it("a note that can't be decrypted stops nobody else's, and stays as it is", async () => {
    const lost = `rkz1:no-such-key:${"A".repeat(60)}`;
    await save(chief, NOTICED_PATH, "- Lost");
    await handles.sql(`UPDATE memory_documents SET content = $3 WHERE "botId" = $1 AND path = $2`, [chief.id, NOTICED_PATH, lost]);
    await collectNoticed(handles.sql, notes);
    expect((await noticed()).map((i) => i.title)).toEqual(["Newer"]);
    expect(await stored(chief, NOTICED_PATH)).toBe(lost);
    expect(await notes.read(chief.id, NOTICED_PATH)).toBe("");
    expect(unreadable).toContain(`${chief.id}:${NOTICED_PATH}`);
    await handles.sql(`UPDATE memory_documents SET content = '' WHERE "botId" = $1 AND path = $2`, [chief.id, NOTICED_PATH]);
    await handles.sql(`DELETE FROM sticks_noticed`);
  });

  it("a board sits when the chief of staff calls it, with a readable brief, minutes and report", async () => {
    const start = Date.now();
    await handles.sql(BOARDS_TABLE_SQL);
    await handles.sql(BOARDS_COST_SQL);
    // Both boards sat this week and quarter already, so only the call opens one, whatever day the test runs.
    for (const board of ["advisory", "directors"])
      await handles.sql(`INSERT INTO sticks_board_sittings (id, space_id, board, reason, regular, seats, phase, opened_at, closed_at, minutes, used_micros) VALUES ($1, $2, $3, 'r', true, '{}', 'sitting', $4, $4, 'Agreed: cut costs.', 0)`, [
        randomUUID(), chief.spaceId, board, new Date(start - MINUTE),
      ]);
    const started: Array<{ id: string; prompt: string }> = [];
    const posted: string[] = [];
    const deps: BoardDeps = {
      query: handles.sql,
      readNote: notes.read,
      leads: async () => [chief],
      isOperator: async () => false,
      startStick: async (stick, prompt) => void started.push({ id: stick.id, prompt }),
      postNote: async (_stick, text) => void posted.push(text),
      onboarding: async () => "done",
      business: async () => true,
      knowledge: async () => () => "",
      accounts: async () => {},
      investors: async () => false,
      timezone: async () => "Africa/Johannesburg",
    };
    await save(chief, BOARD_CALLS_PATH, "directors: buy a second truck");
    expect((await boardsPass(deps, new Date(start))).opened).toBe(1);
    expect(started[0]!.prompt).toContain("Decision: buy a second truck");
    expect(await stored(chief, BOARD_CALLS_PATH)).toBe("");

    await save(chief, BRIEF_FOR_BOARD_PATH, "Truck: yes, the bank has R400k.");
    await boardsPass(deps, new Date(Date.now() + MINUTE));
    const [sitting] = (await handles.sql(`SELECT seats FROM sticks_board_sittings WHERE closed_at IS NULL AND space_id = $1`, [chief.spaceId])) as Array<{ seats: Record<string, string> }>;
    const seat = (key: string): Lead => ({ ...chief, id: sitting!.seats[key]! });
    expect(await instructionsOf(seat("chief"))).toContain("Truck: yes, the bank has R400k.");

    await save(seat("chair"), MINUTES_PATH, "1. Approved: one second-hand truck.");
    await save(seat("chief"), PROXY_REPORT_PATH, "You owe the board three quotes.");
    expect((await boardsPass(deps, new Date(Date.now() + 2 * MINUTE))).closed).toBe(1);
    expect(posted).toEqual(["Board of directors minutes\n1. Approved: one second-hand truck."]);
    expect(await notes.read(chief.id, BOARD_REPORTS_PATH)).toContain("You owe the board three quotes.");
  });

  it("what was scrambled before is put right once: cards come back readable, the rest goes", async () => {
    await handles.sql(`DELETE FROM sticks_instruction_offers`);
    const blocks = "<!-- sticks:owner-tasks -->\ntasks\n<!-- /sticks:owner-tasks -->";
    // As the old code left it: the raw text on the card, in the instructions and in the minutes, and the note emptied.
    const emptied = async (stick: Lead, path: string, words: string) => {
      const raw = await save(stick, path, words);
      await handles.sql(`UPDATE memory_documents SET content = '' WHERE "botId" = $1 AND path = $2`, [stick.id, path]);
      return raw;
    };
    const offered = (id: string, stick: Lead, raw: string, decision: string | null) =>
      handles.sql(`INSERT INTO sticks_instruction_offers (id, bot_id, proposed, decision) VALUES ($1, $2, $3, $4)`, [id, stick.id, raw, decision]);
    await offered("open", sales, await emptied(sales, OFFER_PATH, "Never offer a discount."), null);
    const accepted = await emptied(writer, OFFER_PATH, "Write in English only.");
    await offered("accepted", writer, accepted, "update");
    await handles.sql(`UPDATE bots SET instructions = $2 WHERE id = $1`, [writer.id, `${accepted}\n\n${blocks}`]);
    const declined = await emptied(chief, OFFER_PATH, "Answer in one line.");
    await offered("declined", chief, declined, "not_now");
    const item = await emptied(sales, NOTICED_PATH, "- Quote for Mandy | she asked twice");
    await handles.sql(`INSERT INTO sticks_noticed (id, bot_id, title) VALUES ('n', $1, $2)`, [sales.id, item.slice(0, 140)]);
    await handles.sql(`UPDATE sticks_board_sittings SET minutes = $2 WHERE space_id = $1 AND board = 'advisory'`, [chief.spaceId, item]);
    await handles.sql(`UPDATE memory_documents SET content = $3 WHERE "botId" = $1 AND path = $2`, [
      chief.id, BOARD_REPORTS_PATH, `2026-12-21 Advisory board\n${item}\n---\n2026-12-14 Advisory board\nBring weekly fuel prices.`,
    ]);

    expect(await repairScrambled(handles.sql, handles.prisma, system)).toEqual({ cards: 4, instructions: 1, minutes: 1, reports: 1 });
    expect(await instructionsOf(writer)).toContain(blocks);
    expect(await instructionsOf(writer)).not.toContain("rkz1:");
    await collectOffers(handles.sql, notes);
    await collectNoticed(handles.sql, notes);
    expect((await offerOf(sales))!.proposed).toBe("Never offer a discount.");
    expect((await offerOf(writer))!.proposed).toBe("Write in English only.");
    expect(await offerOf(chief)).toBeNull();
    expect((await noticed()).map((i) => [i.title, i.why])).toEqual([["Quote for Mandy", "she asked twice"]]);
    expect(await notes.read(chief.id, BOARD_REPORTS_PATH)).toBe("2026-12-14 Advisory board\nBring weekly fuel prices.");
    expect(await handles.sql(`SELECT 1 FROM sticks_board_sittings WHERE minutes LIKE 'rkz1:%'`)).toEqual([]);

    expect(await repairScrambled(handles.sql, handles.prisma, system)).toEqual({ cards: 0, instructions: 0, minutes: 0, reports: 0 });
  });
});
