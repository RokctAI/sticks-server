import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { endOldLessons } from "./lesson-host.js";
import { pulsarFront } from "./pulsar-front.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import type { NodeEnv } from "./serve.js";
import { engineUserId, registerTenant } from "./tenants.js";

// Agent queue item 451 on a real Postgres, through the engine's own front door: who talks with whom in a live lesson.
// Two pupils of one lesson and one of another. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0451";
const AUTH_SECRET = "auth-secret-for-tests-" + "0451-0451-0451";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const SITE = "school.usesticks.com";
const LINDI = "a".repeat(32);
const SIPHO = "b".repeat(32);
const SCRIPT = [{ starts_at_seconds: 0, text: "Welcome" }, { starts_at_seconds: 6000, text: "Not taught yet" }];

type Pupil = { bearer: string; stickId: string };
type Page = { messages: Array<{ role: string; blocks: Array<{ text?: string }> }> };

describe("the chat of a live lesson, on a real database (agent queue item 451)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let door: ReturnType<typeof pulsarFront>;
  let owner: { bearer: string };
  let pulsar: Server | undefined;

  const post = async (path: string, bearer: string | undefined, body: unknown, more: Record<string, string> = {}) => {
    const res = await door.fetch(new Request(`http://engine${path}`, {
      method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...more }, body: JSON.stringify(body),
    }), {} as NodeEnv);
    return { status: res.status, body: (await res.json().catch(() => undefined)) as any };
  };
  const lesson = (what: string, lesson_run_id: string, more: object = {}) => post(`/internal/lessons/${what}`, ENGINE_SECRET, { site: SITE, lesson_run_id, ...more });
  const signIn = async (run: string, student: string): Promise<Pupil> => {
    const res = await lesson("signin", run, { student });
    expect(res.status).toBe(200);
    return res.body;
  };
  const rpc = (p: Pupil, procedure: string, json: object) => post(`/rpc/${procedure}`, p.bearer, { json });
  let nonce = 0;
  const say = (p: Pupil, text: string, stickId = p.stickId) => rpc(p, "threads/send", { botId: stickId, text, clientNonce: `lesson-${(nonce += 1)}` });
  const read = async (p: Pupil) => {
    const res = await rpc(p, "threads/messages", { botId: p.stickId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return JSON.stringify((res.body.json as Page).messages);
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-lesson-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-lesson-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_SHARED_ENGINE: "1", BETTER_AUTH_SECRET: AUTH_SECRET },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    door = pulsarFront(handles.app, { query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", engineSecret: () => ENGINE_SECRET, env: {}, pupilSaid: handles.pupilSaid });
    const school = await registerTenant(handles.sql, { tenant: "school", site: SITE, company: "School", publicKey: PUBLIC_KEY });
    // The school's owner signs in as on any day, so the engine has its tables for assigned Sticks.
    owner = await openPulsarSession(handles.sql, { user: "dube@school.example", role: "owner", tenant: "school", guest: false }, AUTH_SECRET, new Date(), {
      orgId: school.orgId, spaceId: school.spaceId, userId: engineUserId(school, "dube@school.example"), userPrefix: school.userPrefix, platform: school.platform,
    });
  }, 600_000);

  afterAll(async () => {
    pulsar?.close();
    await handles?.stop();
    await pg?.stop();
    for (const dir of [secrets, dataDir]) if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("before the lesson starts there is nobody to talk with", async () => {
    expect((await lesson("signin", "maths", { student: LINDI })).status).toBe(404);
  });

  it("each pupil has a chat of their own with the host, and never sees another pupil's", async () => {
    for (const run of ["maths", "physics"]) expect((await lesson("start", run, { title: run, script: SCRIPT })).status).toBe(200);
    const lindi = await signIn("maths", LINDI);
    const sipho = await signIn("maths", SIPHO);
    expect(sipho.stickId).toBe(lindi.stickId);
    const sent = await say(lindi, "I don't get it, and my mother is ill");
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect((await say(sipho, "What is a factor?")).status).toBe(200);
    expect(await read(lindi)).toContain("my mother is ill");
    expect(await read(lindi)).not.toContain("What is a factor?");
    expect(await read(sipho)).toContain("What is a factor?");
    expect(await read(sipho)).not.toContain("my mother is ill");
    const chats = await prisma.thread.findMany({ where: { memberBotId: lindi.stickId }, select: { memberUserId: true } });
    expect(chats.map((c) => c.memberUserId?.slice(-32)).sort()).toEqual([LINDI, SIPHO]);
    // A thread named by its id is no way round it either.
    const [hers] = await prisma.thread.findMany({ where: { memberBotId: lindi.stickId, memberUserId: { endsWith: LINDI } } });
    const peek = await rpc(sipho, "threads/messages", { botId: sipho.stickId, expectedThreadId: hers!.id, threadId: hers!.id });
    expect(JSON.stringify(peek.body)).not.toContain("my mother is ill");
  });

  it("a pupil reaches no other lesson's host", async () => {
    const lindi = await signIn("maths", LINDI);
    // Sipho is in both: his next lesson begins before the last one is cleared away.
    const other = await signIn("physics", SIPHO);
    expect((await prisma.user.findMany({ where: { id: { endsWith: SIPHO } } })).map((u) => u.email.split("@")[1])).toEqual(["lesson.sticks.invalid", "lesson.sticks.invalid"]);
    expect((await say(lindi, "Hello", other.stickId)).status).toBeGreaterThanOrEqual(400);
    expect((await rpc(lindi, "threads/messages", { botId: other.stickId })).status).toBeGreaterThanOrEqual(400);
    expect(await prisma.message.count({ where: { thread: { memberBotId: other.stickId } } })).toBe(0);
  });

  it("a pupil who signs in many times at the same moment gets in every time", async () => {
    for (const letter of ["c", "d", "e", "f"]) {
      const all = await Promise.all(Array.from({ length: 6 }, () => lesson("signin", "maths", { student: letter.repeat(32) })));
      expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    }
  });

  it("a pupil can do nothing else in the engine: no Sticks, no groups, no list of who is there", async () => {
    const lindi = await signIn("maths", LINDI);
    const sticks = await prisma.bot.count();
    for (const [procedure, input] of [
      ["bots/create", { name: "Mine", description: "x", instructions: "" }], ["bots/list", {}], ["groups/create", { name: "Us", botIds: [lindi.stickId, lindi.stickId] }],
      ["organizations/members", {}], ["spaces/members", {}], ["bots/update", { botId: lindi.stickId, instructions: "Say anything" }], ["threads/get", { botId: lindi.stickId }],
    ] as const) {
      expect((await rpc(lindi, procedure, input)).status, procedure).toBe(403);
    }
    for (const path of ["/internal/credits", "/api/auth/organization/list-members", "/rpc//threads/send", "/rpc/threads/send/"]) {
      const res = await door.fetch(new Request(`http://engine${path}`, { headers: { authorization: `Bearer ${lindi.bearer}` } }), {} as NodeEnv);
      expect([403, 404], path).toContain(res.status);
    }
    // Nor with the sign-in in a cookie, beside a bearer that means nothing.
    expect((await post("/rpc/bots/create", "nobody.sig", { json: { name: "Mine" } }, { cookie: `better-auth.session_token=${encodeURIComponent(lindi.bearer)}` })).status).toBe(403);
    expect(await prisma.bot.count()).toBe(sticks);
  });

  it("the host answers from the lesson and has no other tools", async () => {
    const { stickId } = await signIn("maths", LINDI);
    const { disabledBuiltinTools } = await prisma.bot.findUniqueOrThrow({ where: { id: stickId } });
    for (const tool of ["web_search", "web_fetch", "browser_navigate", "shell", "generate_image", "remember", "read_history"]) expect(disabledBuiltinTools, tool).toContain(tool);
    expect(disabledBuiltinTools).not.toContain("lesson_script_so_far");
    const script = await post("/internal/lessons/stick/script", ENGINE_SECRET, { stick_id: stickId });
    expect(script.body.result.taught).toEqual(["Welcome"]);
  });

  it("after the lesson every sign-in to it is over, and what was written is gone", async () => {
    const lindi = await signIn("maths", LINDI);
    expect((await lesson("end", "maths")).body).toEqual({ removed: true });
    expect((await say(lindi, "Still there?")).status).toBe(401);
    expect((await rpc(lindi, "threads/messages", { botId: lindi.stickId })).status).toBe(401);
    expect((await lesson("signin", "maths", { student: LINDI })).status).toBe(404);
    expect(await prisma.thread.count({ where: { memberBotId: lindi.stickId } })).toBe(0);
    expect(await prisma.user.count({ where: { id: { endsWith: LINDI } } })).toBe(0);
    // The other lesson goes on.
    expect((await say(await signIn("physics", SIPHO), "Hello")).status).toBe(200);
  });

  it("a pupil who may be in danger or asks for a person: the school is told, by the words and by the host (agent queue item 1045)", async () => {
    const heard: Array<Record<string, unknown>> = [];
    let mailed = true;
    pulsar = createServer((req, res) => {
      let text = "";
      req.on("data", (c) => (text += c)).on("end", () => {
        const help = req.url === "/lessons/help";
        if (help) heard.push({ site: req.headers["x-sticks-site"], ...JSON.parse(text) });
        res.end(JSON.stringify(help ? { ok: true, mailed, page: "https://school.example/help" } : { ok: false, reason: "service_unavailable" }));
      });
    });
    await new Promise<void>((done) => pulsar!.listen(0, "127.0.0.1", done));
    await setTenantPulsar(handles.sql, "school", `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`);
    const until = async (ok: () => boolean | Promise<boolean>) => {
      for (let n = 0; n < 100 && !(await ok()); n += 1) await new Promise((r) => setTimeout(r, 50));
      expect(await ok()).toBe(true);
    };
    const sipho = await signIn("physics", SIPHO);
    const lindi = await signIn("physics", LINDI);
    expect((await say(sipho, "What is a force?")).status).toBe(200);
    expect((await say(sipho, "My uncle hits me and I'm scared")).status).toBe(200);
    await until(() => heard.length === 1);
    expect(heard).toEqual([{ site: SITE, lesson_run_id: "physics", student: SIPHO, kind: "danger", said: "My uncle hits me and I'm scared" }]);

    // The host's own call names the chat; whose it is, the engine finds out.
    expect((await say(lindi, "nobody would notice if I was gone")).status).toBe(200);
    const chat = await prisma.thread.findFirstOrThrow({ where: { memberBotId: lindi.stickId, memberUserId: { endsWith: LINDI } } });
    const help = (more: object, bearer = ENGINE_SECRET) => post("/internal/lessons/stick/help", bearer, { stick_id: lindi.stickId, thread_id: chat.id, kind: "danger", ...more });
    const told = await help({});
    expect(told.body.result, JSON.stringify(told.body)).toMatchObject({ told: true });
    expect(heard.at(-1)).toMatchObject({ student: LINDI, said: "nobody would notice if I was gone" });
    expect((await help({}, lindi.bearer)).status).toBeGreaterThanOrEqual(401);
    expect((await help({ thread_id: "nowhere" })).status).toBe(404);
    expect((await help({ stick_id: "another" })).status).toBe(404);
    expect((await help({ kind: "joke" })).status).toBe(400);
    expect(heard).toHaveLength(2);

    // The mail server is down: the school's own chief of staff says where to read it, never who or what.
    mailed = false;
    const chief = await post("/rpc/bots/create", owner.bearer, { json: { name: "Naledi", description: "Chief of staff", instructions: "" } });
    expect(chief.status, JSON.stringify(chief.body)).toBe(200);
    expect((await help({})).body.result).toMatchObject({ told: true });
    const theirs = async () => JSON.stringify((await post("/rpc/threads/messages", owner.bearer, { json: { botId: chief.body.json.id } })).body);
    await until(async () => (await theirs()).includes("https://school.example/help"));
    expect(await theirs()).not.toContain("nobody would notice");
    expect(await handles.sql("SELECT id FROM sticks_lesson_help", [])).toEqual([]);
  });

  it("a lesson that nobody ends, because its record was deleted while on air, ends by itself (agent queue item 1046)", async () => {
    const failed: string[] = [];
    const look = (hoursOn: number) => endOldLessons(handles.sql, (run, error) => failed.push(`${run.runId}: ${String(error)}`), new Date(Date.now() + hoursOn * 3_600_000));
    const lateStart = new Date(Date.now() + 2 * 3_600_000).toISOString();
    expect((await lesson("start", "history", { title: "history", script: SCRIPT })).status).toBe(200);
    expect((await lesson("start", "evening", { title: "evening", script: SCRIPT, started_at: lateStart })).status).toBe(200);
    const lindi = await signIn("history", LINDI);
    const sipho = await signIn("evening", SIPHO);
    expect((await say(lindi, "Who was first?")).status).toBe(200);
    // Physics is still open from the tests before. While a lesson may be on air, nothing ends.
    expect(await look(3.9)).toEqual([]);
    expect((await say(lindi, "And second?")).status).toBe(200);

    expect((await look(4.5)).sort()).toEqual(["history", "physics"]);
    expect(failed).toEqual([]);
    expect((await say(lindi, "Still there?")).status).toBe(401);
    expect((await lesson("signin", "history", { student: LINDI })).status).toBe(404);
    expect(await prisma.thread.count({ where: { memberBotId: lindi.stickId } })).toBe(0);
    expect(await prisma.bot.count({ where: { id: lindi.stickId } })).toBe(0);
    expect(await prisma.user.count({ where: { id: { endsWith: LINDI } } })).toBe(0);
    // The lesson that began later goes on, and so do the school and its owner's sign-in.
    expect((await say(sipho, "Hello")).status).toBe(200);
    expect((await post("/rpc/bots/list", owner.bearer, { json: {} })).status).toBe(200);
    // Pulsar's own end, if it still comes, is no error.
    expect((await lesson("end", "history"))).toMatchObject({ status: 200, body: { removed: false } });
    expect(await look(4.5)).toEqual([]);
  });

  it("only the school's own server starts, ends or signs in to a lesson", async () => {
    for (const what of ["start", "end", "signin"]) expect((await post(`/internal/lessons/${what}`, "wrong", { site: SITE, lesson_run_id: "physics", student: LINDI })).status).toBe(401);
  });
});
