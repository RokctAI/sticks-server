import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import { createThreadMessage, type PrismaClient } from "../../../packages/db/src/index.ts";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";
import { deleteEngineAccount } from "./account-delete.js";
import { DAY_PLAN_HEADING, DAY_PLAN_ROUTINE, dayPlanForRun, dayPlanMayRun, type DayPlanDeps, type DayPlanView, planWritten, plannerFor, answerPlan, dayPlanView, setDayPlan } from "./day-plan.js";
import { defaultCompanyHours, DutyStore } from "./duty.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { ensureHubTeamSpace, ensureSeniorChiefOfStaff } from "./hub-team.js";
import { blocksText } from "./keep-going-wiring.js";
import { ensureMorningBrief } from "./lead-stick.js";
import { saveOperator } from "./operator.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// Agent queue item 483 on a real Postgres with the engine's own tables, hooks and routes: a made-up business, its two
// owners and a staff member. The calendar is a stand-in; the model is left out, so its messages are written here.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0483";
const AUTH_SECRET = "auth-secret-for-tests-" + "0483-0483-0483";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const TZ = "Africa/Johannesburg";
const at = (day: string, time = "07:30") => new Date(`2027-01-${day}T${time}:00+02:00`);
const plan = (day: string) =>
  "Three quotes went out yesterday.\n\n```day\n" +
  JSON.stringify({ date: `2027-01-${day}`, day: [{ at: "09:00", until: "10:00", ref: "ab12", title: "Finish the supplier quote", why: "due today" }], sticks: [], calendar_app: "Google Calendar" }) +
  "\n```";

describe("a Stick plans its owner's day, on a real database (agent queue item 483)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let acme: Tenant;
  let ann: { userId: string; org: string };
  let ben: { userId: string; org: string };
  let cal: { userId: string; org: string };
  let chief: string;
  let connected = true;
  let ran: Array<{ who: string; tool: string; args: Record<string, unknown> }> = [];
  let woken: string[] = [];
  let calendarFails = false;
  let own: unknown;
  let commands: Array<{ who: string; cmd: string; payload: unknown }> = [];
  let deps: DayPlanDeps;

  const signIn = async (t: Tenant, user: string, role: "owner" | "admin" | "member") => {
    const userId = engineUserId(t, user);
    await openPulsarSession(handles.sql, { user, role, tenant: t.tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId, userPrefix: t.userPrefix, platform: t.platform,
    });
    return { userId, org: t.orgId };
  };
  const hire = async (t: Tenant, name: string, role: string, userId: string) => {
    const id = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, '', '#A97EFE', now(), now())`,
      [id, t.spaceId, userId, name, role],
    );
    await ensureStickSetup(handles.sql, { id, spaceId: t.spaceId, userId });
    return id;
  };
  const makeRun = async (stick: string, userId: string, trigger: string, routineId?: string) => {
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: stick }, include: { thread: true } });
    const base = { spaceId: bot.spaceId, botId: stick, threadId: bot.thread!.id, userId };
    const task = await prisma.task.create({ data: { ...base, prompt: "test", status: "running" } });
    const run = await prisma.run.create({ data: { ...base, taskId: task.id, status: "running", trigger, ...(routineId ? { routineId } : {}) } });
    return { runId: run.id, botId: stick, userId, trigger, threadId: bot.thread!.id };
  };
  const briefOf = async (stick: string) => (await prisma.routine.findFirstOrThrow({ where: { botId: stick, name: "Morning brief" } })).id;
  /** A run that writes this message, finished the way the engine sees it. */
  const says = async (stick: string, userId: string, trigger: string, text: string, routineId?: string) => {
    const run = await makeRun(stick, userId, trigger, routineId);
    const m = await createThreadMessage(prisma, { threadId: run.threadId, role: "bot", botId: stick, runId: run.runId, blocks: [{ kind: "text", text }] });
    await prisma.run.update({ where: { id: run.runId }, data: { status: "completed", completedAt: new Date() } });
    const kept = await planWritten(deps, { runId: run.runId, outcome: "completed", botId: stick });
    return { id: m.id, kept };
  };
  const forget = () => handles.sql(`DELETE FROM sticks_day_plans`, []);

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-dayplan-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-dayplan-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    acme = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: PUBLIC_KEY });
    ann = await signIn(acme, "ann@acme.co", "owner");
    ben = await signIn(acme, "ben@acme.co", "owner");
    cal = await signIn(acme, "cal@acme.co", "member");
    chief = await hire(acme, "Naledi", "Chief of staff", ann.userId);
    await hire(acme, "Thandi", "Customer care", ann.userId);
    await ensureMorningBrief(handles.sql, TZ, async () => undefined);
    const duty = new DutyStore(handles.sql);
    await duty.setCompanyHours(acme.orgId, defaultCompanyHours(TZ));
    deps = {
      query: handles.sql,
      timezone: TZ,
      hoursOf: async (org) => (await duty.companyHours(org))?.hours ?? null,
      connected: async (_stick, _who, app) => connected && app === "google_calendar",
      runTool: async (_stick, who, tool, args) => {
        ran.push({ who, tool, args });
        if (calendarFails) throw new Error("Calendar 500");
        return { items: [{ summary: "Call with the bank", start: { dateTime: "2027-01-04T10:00:00+02:00" }, end: { dateTime: "2027-01-04T11:00:00+02:00" } }] };
      },
      label: () => "Google Calendar",
      pulsar: async (_stick, who, cmd, payload) => {
        commands.push({ who, cmd, payload });
        if (own === undefined) throw new Error("no such call");
        return own;
      },
      message: async (id) => {
        const m = await prisma.message.findUnique({ where: { id }, include: { thread: true } });
        return m && m.role === "bot" && m.thread.botId ? { botId: m.thread.botId, runId: m.runId, text: blocksText(m.blocks), at: m.createdAt } : undefined;
      },
      lastReply: async (runId) => (await prisma.message.findFirst({ where: { runId, role: "bot" }, orderBy: { seq: "desc" } }))?.id,
      wake: async (id) => void woken.push(id),
    };
  }, 600_000);

  beforeEach(() => {
    [ran, woken, connected, calendarFails] = [[], [], true, false];
    [own, commands] = [undefined, []];
  });

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    if (secrets) await rm(secrets, { recursive: true, force: true });
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("before the owner's yes: the chief of staff is the planner, nothing is read and no run is told anything", async () => {
    const view = await dayPlanView(deps, ann);
    expect(view).toMatchObject({ state: "ask", planner: { id: chief, name: "Naledi" }, calendar: "Google Calendar", others: true, plans: [] });
    expect(await dayPlanForRun(deps, await makeRun(chief, ann.userId, "routine", await briefOf(chief)), at("04"))).toBeUndefined();
    expect(await dayPlanForRun(deps, await makeRun(chief, ann.userId, "user"), at("04"))).toBeUndefined();
    expect((await says(chief, ann.userId, "routine", plan("04"), await briefOf(chief))).kept).toBe(false);
    expect(ran).toEqual([]);
    // Someone who does not own the business is not offered it and cannot switch it on.
    expect((await dayPlanView(deps, cal)).state).toBe("none");
    await expect(setDayPlan(deps, cal, true)).rejects.toMatchObject({ status: 403 });
  });

  it("after the yes, the brief is told today's hours, meetings and team, read in the owner's name", async () => {
    expect(await setDayPlan(deps, ann, true, at("04"))).toMatchObject({ state: "on", quiet: false });
    // The brief carries the plan, so no routine of its own is made.
    expect(woken).toEqual([]);
    const note = await dayPlanForRun(deps, await makeRun(chief, ann.userId, "routine", await briefOf(chief)), at("04"));
    expect(note).toContain(DAY_PLAN_HEADING);
    expect(note).toContain("It is 07:30 on 2027-01-04");
    expect(note).toContain('10:00 to 11:00 "Call with the bank"');
    expect(note).toContain("Thandi (Customer care)");
    expect(ran).toEqual([{ who: ann.userId, tool: "calendar_list_events", args: { start: "2027-01-03T22:00:00.000Z", end: "2027-01-04T22:00:00.000Z", limit: 100 } }]);
  });

  it("an owner's other businesses count, asked in their name; their names stay out of a chat that others can read", async () => {
    const hold = (here: boolean, at: string, until: string) => ({ here, name: here ? "Acme" : "Globex", at: `2027-01-04 ${at}`, until: `2027-01-04 ${until}` });
    own = { businesses: [{}, {}], held: [hold(false, "12:00", "13:00")], clashes: [] };
    const run = await makeRun(chief, ann.userId, "routine", await briefOf(chief));
    const note = await dayPlanForRun(deps, run, at("04"));
    expect(commands).toEqual([{ who: ann.userId, cmd: "api.my_calendar.days", payload: { day: "2027-01-04", count: 1 } }]);
    expect(note).toContain("The owner is also taken today: 12:00 to 13:00.");
    expect(note).not.toContain("Globex");
    // Ben and Cal gone from the space: only the owner reads it now.
    const others = (await handles.sql(`DELETE FROM space_members WHERE "spaceId" = $1 AND "userId" <> $2 RETURNING *`, [acme.spaceId, ann.userId])) as Array<Record<string, unknown>>;
    expect(await dayPlanForRun(deps, run, at("04"))).toContain("12:00 to 13:00 for Globex");
    for (const m of others) {
      const cols = Object.keys(m);
      await handles.sql(`INSERT INTO space_members (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(m));
    }
  });

  it("the engine itself carries the note into runs", async () => {
    const run = await makeRun(chief, ann.userId, "user");
    const notes = await Promise.all(sticksRunNotes.map((n) => n({ ...run, spaceId: acme.spaceId, prompt: "Plan my day", model: { provider: "anthropic", id: "test" } }).catch(() => undefined)));
    expect(notes.filter((n) => n?.includes(DAY_PLAN_HEADING))).toHaveLength(1);
  });

  it("in the chat only its owner is planned for, and other routines are told nothing", async () => {
    const mine = await dayPlanForRun(deps, await makeRun(chief, ann.userId, "user"), at("04"));
    expect(mine).toContain("Only when the owner asks you to plan their day");
    expect(ran).toEqual([]);
    expect(await dayPlanForRun(deps, await makeRun(chief, ben.userId, "user"), at("04"))).toBeUndefined();
    expect(await dayPlanForRun(deps, await makeRun(chief, ann.userId, "bot_message"), at("04"))).toBeUndefined();
    const other = await prisma.routine.create({ data: { spaceId: acme.spaceId, botId: chief, userId: ann.userId, name: "Weekly review", prompt: "Look back", crons: ["0 8 * * 1"], timezone: TZ } });
    expect(await dayPlanForRun(deps, await makeRun(chief, ann.userId, "routine", other.id), at("04"))).toBeUndefined();
    // The business's other owner sees that this Stick plans somebody's day already.
    expect((await dayPlanView(deps, ben)).state).toBe("taken");
    await expect(setDayPlan(deps, ben, true)).rejects.toMatchObject({ status: 403 });
  });

  it("a calendar that does not answer never stops the brief", async () => {
    calendarFails = true;
    expect(await dayPlanForRun(deps, await makeRun(chief, ann.userId, "routine", await briefOf(chief)), at("04"))).toContain("did not answer just now");
    connected = false;
    expect(await dayPlanForRun(deps, await makeRun(chief, ann.userId, "routine", await briefOf(chief)), at("04"))).toContain("No calendar is connected");
  });

  it("yes puts the owner's times in their calendar only when they ticked it, and only once", async () => {
    const { id, kept } = await says(chief, ann.userId, "routine", plan("04"), await briefOf(chief));
    expect(kept).toBe(true);
    const calendar = [{ title: "Finish the supplier quote", from: "2027-01-04T09:30:00+02:00", until: "2027-01-04T10:00:00+02:00" }];
    await expect(answerPlan(deps, ben, { message_id: id, decision: "yes", calendar })).rejects.toMatchObject({ status: 404 });
    await expect(answerPlan(deps, ann, { message_id: "nothing", decision: "yes" })).rejects.toMatchObject({ status: 404 });
    await expect(answerPlan(deps, ann, { message_id: id, decision: "maybe" })).rejects.toMatchObject({ status: 400 });
    expect(ran).toEqual([]);
    expect(await answerPlan(deps, ann, { message_id: id, decision: "yes", calendar })).toEqual({ ok: true, decision: "yes", calendar: { label: "Google Calendar", made: 1, failed: 0 } });
    expect(ran).toEqual([{ who: ann.userId, tool: "calendar_create_event", args: { summary: "Finish the supplier quote", start: "2027-01-04T07:30:00.000Z", end: "2027-01-04T08:00:00.000Z" } }]);
    expect(await answerPlan(deps, ann, { message_id: id, decision: "yes", calendar })).toEqual({ ok: true, decision: "yes", calendar: null });
    expect(ran).toHaveLength(1);
    expect((await dayPlanView(deps, ann)).plans).toEqual([{ message_id: id, day: "2027-01-04", decision: "yes" }]);
    // The day is planned, so a second brief that morning leaves the plan out.
    expect(await dayPlanForRun(deps, await makeRun(chief, ann.userId, "routine", await briefOf(chief)), at("04"))).toBeUndefined();

    const next = await says(chief, ann.userId, "user", plan("05"));
    ran = [];
    expect(await answerPlan(deps, ann, { message_id: next.id, decision: "yes" })).toEqual({ ok: true, decision: "yes", calendar: null });
    expect(ran).toEqual([]);
  });

  it("says when the calendar did not take a time", async () => {
    const { id } = await says(chief, ann.userId, "user", plan("06"));
    calendarFails = true;
    const calendar = [{ title: "Finish the supplier quote", from: "2027-01-06T09:00:00+02:00", until: "2027-01-06T10:00:00+02:00" }];
    expect((await answerPlan(deps, ann, { message_id: id, decision: "yes", calendar })).calendar).toEqual({ label: "Google Calendar", made: 0, failed: 1 });
  });

  it("three mornings without an answer: the plan stays out of the brief until the owner asks for one", async () => {
    await forget();
    const brief = await briefOf(chief);
    const morning = (day: string) => makeRun(chief, ann.userId, "routine", brief).then((r) => dayPlanForRun(deps, r, at(day)));
    for (const day of ["11", "12", "13"]) {
      expect(await morning(day)).toContain(DAY_PLAN_HEADING);
      await says(chief, ann.userId, "routine", plan(day), brief);
    }
    expect(await morning("14")).toBeUndefined();
    expect((await dayPlanView(deps, ann, at("14"))).quiet).toBe(true);
    // Asking still works, and mornings start again after it.
    expect(await dayPlanForRun(deps, await makeRun(chief, ann.userId, "user"), at("14"))).toContain(DAY_PLAN_HEADING);
    await says(chief, ann.userId, "user", plan("14"));
    expect(await morning("15")).toContain(DAY_PLAN_HEADING);
  });

  it("switching it on again starts the mornings again; off stops everything", async () => {
    await forget();
    const brief = await briefOf(chief);
    for (const day of ["18", "19", "20"]) await says(chief, ann.userId, "routine", plan(day), brief);
    expect((await dayPlanView(deps, ann, at("21"))).quiet).toBe(true);
    expect(await setDayPlan(deps, ann, true, at("21"))).toMatchObject({ state: "on", quiet: false });
    expect(await setDayPlan(deps, ann, false, at("21"))).toMatchObject({ state: "off", plans: [] });
    expect(await dayPlanForRun(deps, await makeRun(chief, ann.userId, "routine", brief), at("21"))).toBeUndefined();
    expect(await dayPlanForRun(deps, await makeRun(chief, ann.userId, "user"), at("21"))).toBeUndefined();
    // With Ann's off, Ben may have his own day planned by it.
    expect((await dayPlanView(deps, ben)).state).toBe("ask");
  });

  it("an owner who is no longer one is planned for no more", async () => {
    await setDayPlan(deps, ben, true, at("21"));
    expect(await dayPlanForRun(deps, await makeRun(chief, ben.userId, "user"), at("21"))).toContain(DAY_PLAN_HEADING);
    await handles.sql(`UPDATE member SET role = 'member' WHERE "userId" = $1`, [ben.userId]);
    expect(await dayPlanForRun(deps, await makeRun(chief, ben.userId, "user"), at("21"))).toBeUndefined();
    await handles.sql(`UPDATE member SET role = 'owner' WHERE "userId" = $1`, [ben.userId]);
    await setDayPlan(deps, ben, false, at("21"));
  });

  it("when the chief of staff runs the company, the owner's PA plans, with a morning of its own, and asks for itself", async () => {
    await setDayPlan(deps, ann, true, at("21"));
    await saveOperator(handles.sql, acme.spaceId, chief, [{ name: "Dee", email: "dee@example.com" }]);
    const pa = (await plannerFor(handles.sql, ann.org, ann.userId))!;
    expect(pa.id).not.toBe(chief);
    // The yes was for the chief of staff, not for the Stick that took its place.
    expect((await dayPlanView(deps, ann)).state).toBe("ask");
    await setDayPlan(deps, ann, true, at("21"));
    const [routine] = await prisma.routine.findMany({ where: { botId: pa.id, name: DAY_PLAN_ROUTINE } });
    expect(routine).toMatchObject({ active: true, crons: ["30 7 * * 1-5"], timezone: TZ });
    expect(woken).toEqual([routine!.id]);
    expect(await dayPlanForRun(deps, await makeRun(pa.id, pa.userId, "routine", routine!.id), at("22"))).toContain(DAY_PLAN_HEADING);
    expect(await dayPlanMayRun(deps, { id: routine!.id, botId: pa.id }, at("22"))).toBe(true);
    // Ignored three times, its own morning does not run at all.
    await forget();
    for (const day of ["22", "25", "26"]) await says(pa.id, pa.userId, "routine", plan(day), routine!.id);
    expect(await dayPlanMayRun(deps, { id: routine!.id, botId: pa.id }, at("27"))).toBe(false);
    expect(await dayPlanMayRun(deps, { id: await briefOf(chief), botId: chief }, at("27"))).toBe(true);
    await setDayPlan(deps, ann, false, at("27"));
    expect((await prisma.routine.findUniqueOrThrow({ where: { id: routine!.id } })).active).toBe(false);
    // On again uses the same routine, not a second one.
    await setDayPlan(deps, ann, true, at("27"));
    expect(await prisma.routine.count({ where: { botId: pa.id, name: DAY_PLAN_ROUTINE, active: true } })).toBe(1);
    await saveOperator(handles.sql, acme.spaceId, null, []);
  });

  it("in the hub, its senior chief of staff plans the platform owner's day", async () => {
    const hub = await registerTenant(handles.sql, { tenant: "hub", site: "platform.usesticks.com", company: "Sticks Platforms", publicKey: PUBLIC_KEY });
    const boss = await signIn(hub, "boss@example.com", "owner");
    await hire(hub, "Lerato", "Chief of staff", boss.userId);
    const space = await ensureHubTeamSpace(handles.sql, hub.orgId, boss.userId);
    const senior = await ensureSeniorChiefOfStaff(handles.sql, space, boss.userId);
    expect((await plannerFor(handles.sql, boss.org, boss.userId))?.id).toBe(senior.id);
    const staff = await signIn(hub, "staff@example.com", "owner");
    expect((await plannerFor(handles.sql, staff.org, staff.userId))?.id).not.toBe(senior.id);
  });

  it("the routes answer only for the person signed in", async () => {
    const res = await handles.app.request("/internal/day-plan", { headers: { origin: ORIGIN } });
    expect(res.status).toBe(401);
    const post = (path: string, body: unknown, cookie: string) =>
      handles.app.request(path, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, cookie }, body: JSON.stringify(body) });
    expect((await post("/internal/day-plan", { on: true }, "")).status).toBe(401);
    expect((await post("/internal/day-plan/answer", { message_id: "x", decision: "yes" }, "")).status).toBe(401);
    // A person who signed up straight in the engine, whose organization is their own.
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `day-${Date.now()}@sticks.test`, password: "test-password-123", name: "Day tester" }),
    });
    const cookie = signup.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const made = await handles.app.request("/rpc/bots/create", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie },
      body: JSON.stringify({ json: { name: "Zola", title: "Zola", description: "Chief of staff", instructions: "" } }),
    });
    expect(made.status).toBeLessThan(400);
    const view = (await (await handles.app.request("/internal/day-plan", { headers: { origin: ORIGIN, cookie } })).json()) as DayPlanView;
    expect(view).toMatchObject({ state: "ask", planner: { name: "Zola" }, calendar: null, others: false });
    expect((await post("/internal/day-plan", { on: "yes" }, cookie)).status).toBe(400);
    expect(await (await post("/internal/day-plan", { on: true }, cookie)).json()).toMatchObject({ state: "on" });
    const { id } = await says(view.planner!.id, (await prisma.bot.findUniqueOrThrow({ where: { id: view.planner!.id } })).userId, "user", plan("28"));
    const answered = await post("/internal/day-plan/answer", { message_id: id, decision: "not_today" }, cookie);
    expect(await answered.json()).toEqual({ ok: true, decision: "not_today", calendar: null });
    expect((await post("/internal/day-plan/answer", { message_id: "nothing", decision: "yes" }, cookie)).status).toBe(404);
  });

  it("deleting the account forgets the yes and the plans", async () => {
    await setDayPlan(deps, ann, true, at("28"));
    await deleteEngineAccount(handles.sql, acme, "ann@acme.co");
    expect(await handles.sql(`SELECT 1 FROM sticks_day_plan_owners WHERE user_id = $1`, [ann.userId])).toEqual([]);
    expect(await handles.sql(`SELECT 1 FROM sticks_day_plans WHERE user_id = $1`, [ann.userId])).toEqual([]);
  });
});
