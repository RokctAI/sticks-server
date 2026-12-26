import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import { createThreadMessage, type PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import type { LastResult } from "./last-results.js";

// Ray 2026-12-24, "Yes, build it": home shows what a resting Stick finished last. On a real Postgres, with the board's own
// calls and messages stored the way upstream stores them.
const ORIGIN = "http://127.0.0.1:5173";
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

describe("what a Stick finished last", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let cookie = "";
  let made = 0;
  let spare: string | undefined;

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
  const signUp = async (name: string) => {
    const res = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `${name}-${Date.now()}@sticks.test`, password: "test-password-123", name }),
    });
    expect(res.status).toBeLessThan(400);
    return sessionCookieHeader(res);
  };
  const results = async (as = cookie) => {
    const res = await handles.app.request("/internal/last-results", { headers: { cookie: as } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { results: LastResult[] }).results;
  };
  /** Without the time, which has a test of its own. */
  const result = async (id: string, as = cookie) => {
    const r = (await results(as)).find((x) => x.id === id);
    return r && [r.kind, r.text, r.failed];
  };
  const newStick = async (description = "Sales") => (await rpc<{ id: string }>("bots/create", { name: `Stick ${(made += 1)}`, title: "", description, instructions: "" })).id;

  const job = async (botId: string, title: string, status = "done", minutesAgo = 0) => {
    // Handed over in the table: over the call the Stick would start on the job at once, and that work's own end, some
    // time during the test, would count as something that went well. The call wants a Stick, so another one gets it first.
    spare ??= await newStick();
    const t = await rpc<{ id: string }>("tickets/create", { title, assigneeBotId: spare });
    if (status !== "todo") await rpc("tickets/move", { id: t.id, status });
    await handles.sql(`UPDATE tickets SET "assigneeBotId" = $2 WHERE id = $1`, [t.id, botId]);
    if (minutesAgo) await handles.sql(`UPDATE tickets SET "completedAt" = $2 WHERE id = $1`, [t.id, ago(minutesAgo)]);
    return t.id;
  };
  /** A finished run of the Stick with its reply; `tools` says whether the reply used any. */
  const run = async (botId: string, o: { trigger?: string; tools?: boolean; status?: string; minutesAgo?: number; routineId?: string; userId?: string } = {}) => {
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId } });
    const at = ago(o.minutesAgo ?? 1);
    const ids = { spaceId: thread.spaceId, userId: o.userId ?? thread.userId, botId, threadId: thread.id };
    const task = await prisma.task.create({ data: { ...ids, prompt: "A job.", status: "completed" } });
    const row = await prisma.run.create({
      data: { ...ids, taskId: task.id, trigger: o.trigger ?? "user", routineId: o.routineId, status: "running", startedAt: new Date(at.getTime() - 30_000) },
    });
    const blocks = [...(o.tools === false ? [] : [{ kind: "steps", steps: [{ label: "Looked it up" }] }]), { kind: "text", text: "Done." }];
    await createThreadMessage(prisma, { threadId: thread.id, role: "bot", botId, runId: row.id, blocks: blocks as never });
    await prisma.run.update({ where: { id: row.id }, data: { status: o.status ?? "completed", completedAt: at } });
    return row.id;
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-last-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), "engine-secret-for-tests-" + "last");
    dataDir = await mkdtemp(join(tmpdir(), "sticks-last-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    cookie = await signUp("ray");
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const timed = async (botId: string, name: string, memberUserId?: string) => {
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId } });
    return (await prisma.routine.create({ data: { spaceId: thread.spaceId, botId, userId: thread.userId, name, prompt: "Look.", crons: ["0 7 * * *"], memberUserId } })).id;
  };

  it("a new Stick has none, and a job on the board shows its title and when", async () => {
    const id = await newStick();
    expect(await result(id)).toBeUndefined();
    await job(id, "  Quote for\n Thandi ", "done", 60);
    expect(await result(id)).toEqual(["job", "Quote for Thandi", false]);
    const { at } = (await results()).find((r) => r.id === id)!;
    expect(at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(Math.abs(new Date(at).getTime() - ago(60).getTime())).toBeLessThan(60_000);
    await job(id, "Letter to the bank", "review"); // finished too, it waits for a look
    expect(await result(id)).toEqual(["job", "Letter to the bank", false]);
    await job(id, "Still busy", "doing");
    expect(await result(id)).toEqual(["job", "Letter to the bank", false]);
  });

  it("the newest counts: timed work by its name, a chat without words", async () => {
    const id = await newStick();
    await job(id, "Old job", "done", 500);
    await run(id, { trigger: "routine", routineId: await timed(id, "Morning brief"), minutesAgo: 300 });
    expect(await result(id)).toEqual(["timed", "Morning brief", false]);
    await run(id, { minutesAgo: 200 });
    expect(await result(id)).toEqual(["chat", "", false]);
    await run(id, { minutesAgo: 100, tools: false }); // "thanks", "you're welcome"
    await run(id, { minutesAgo: 90, trigger: "routine", tools: false }); // nothing to do this time
    expect(await result(id)).toEqual(["chat", "", false]);
  });

  it("work that stopped on an error says so, with its job where that is certain, until something goes well", async () => {
    const id = await newStick();
    await job(id, "Done before", "done", 500);
    await run(id, { trigger: "routine", routineId: await timed(id, "Weekly report"), status: "failed", minutesAgo: 60 });
    expect(await result(id)).toEqual(["timed", "Weekly report", true]);
    await job(id, "Papers for the tender", "doing");
    await handles.sql(`UPDATE tickets SET "createdAt" = $2 WHERE "assigneeBotId" = $1`, [id, ago(400)]);
    await run(id, { trigger: "tickets", status: "failed", minutesAgo: 50 });
    expect(await result(id)).toEqual(["job", "Papers for the tender", true]);
    await handles.sql(`UPDATE tickets SET "createdAt" = $2 WHERE id = $1`, [await job(id, "Another one", "todo"), ago(300)]);
    expect(await result(id)).toEqual(["job", "", true]); // it could be either
    await run(id, { minutesAgo: 40, tools: false });
    expect(await result(id)).toEqual(["job", "Done before", false]);
  });

  it("somebody's own chat and timed work stay theirs, and the board is everybody's", async () => {
    const id = await newStick();
    const cook = await signUp("staff");
    const [staff] = (await handles.sql(`SELECT id FROM "user" WHERE email LIKE 'staff-%'`, [])) as Array<{ id: string }>;
    const { spaceId } = await prisma.thread.findFirstOrThrow({ where: { botId: id } });
    expect((await results(cook)).map((r) => r.id)).not.toContain(id);
    await job(id, "On the board", "done", 500);
    await run(id, { userId: staff!.id, minutesAgo: 30 }); // the staff member asked this
    await run(id, { trigger: "routine", routineId: await timed(id, "For the staff member", staff!.id), minutesAgo: 20 });
    expect(await result(id)).toEqual(["job", "On the board", false]);

    const { organizationId } = await prisma.space.findUniqueOrThrow({ where: { id: spaceId } });
    await prisma.member.create({ data: { id: `m-${id}`, organizationId, userId: staff!.id, role: "member", createdAt: new Date() } });
    // Whoever joins the business may already have been put in its spaces by the database.
    await prisma.spaceMember.upsert({
      where: { spaceId_userId: { spaceId, userId: staff!.id } },
      update: { role: "member" },
      create: { id: `s-${id}`, spaceId, organizationId, userId: staff!.id, role: "member", createdAt: new Date() },
    });
    expect(await result(id, cook)).toBeUndefined(); // in the space, but the Stick isn't assigned to them
    await handles.sql(`INSERT INTO sticks_assignments (bot_id, space_id, person, person_name, kind) VALUES ($1, $2, $3, 'Staff', 'pa')`, [id, spaceId, staff!.id]);
    expect(await result(id, cook)).toEqual(["chat", "", false]);
  });

  it("somebody signed out sees nothing, and an archived Stick is gone", async () => {
    expect((await handles.app.request("/internal/last-results")).status).toBe(401);
    const id = await newStick();
    await job(id, "Gone");
    await handles.sql(`UPDATE bots SET "archivedAt" = now() WHERE id = $1`, [id]);
    expect(await result(id)).toBeUndefined();
  });
});
