import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deleteSpentRoutine } from "../../../packages/adapters/src/routines/routine-end.ts";
import { cancelScheduleFromTool } from "../../../packages/adapters/src/tools/schedule/schedule-update.ts";
import { createScheduleFromTool } from "../../../packages/adapters/src/tools/schedule-tools.ts";
import { asSystem, runAsTenant } from "../../../packages/db/src/database/row-security.ts";
import { routineWakeupJob } from "../../../packages/adapter-kit/src/index.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { ensureOwnerPa } from "./owner-pa.js";
import { mayEditPlan } from "./plan-editor.js";
import { exportEngineRows } from "./engine-rows.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { giveRoutine } from "./given-routines.js";
import { BRIEF_NAME, ensureMorningBrief, leadSticks } from "./lead-stick.js";
import { callerFor } from "./mailbox-check.js";
import { ensureMarketWatch, ensureMarketWatchRoutines, MARKET_WATCH_ROUTINE } from "./market-watch.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { ensurePersonalizeOffer, PERSONALIZE_NAME } from "./personalize.js";
import { offeredOnOwnClock } from "./routine-offers.js";
import { openPulsarSession } from "./pulsar-session.js";
import { MEETINGS, syncRhythm } from "./rhythm.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";
import { ensureWeeklyReview, REVIEW_NAME } from "./weekly-review.js";

// Agent queue item 1149 on a real Postgres with the engine's own tables, routes and tools: what an owner takes off or
// renames of the regular work the engine gives a Stick stays that way, whatever the pass every 15 minutes finds. Two
// businesses as a sign-up leaves them, and one whose owner hired the Sticks. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1149";
const AUTH_SECRET = "auth-secret-for-tests-" + "1149-1149-1149";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const TZ = "Africa/Johannesburg";
const HUDDLE = "Morning huddle";
const EVERYTHING = [BRIEF_NAME, REVIEW_NAME, MARKET_WATCH_ROUTINE, PERSONALIZE_NAME, ...MEETINGS.map((m) => m.name)].sort();

describe("regular work the engine gives once (agent queue item 1149)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  const tenants: Record<string, Tenant> = {};
  const people: Record<string, { id: string; bearer: string }> = {};
  const chief: Record<string, string> = {};
  let staff = 6;

  const signIn = async (tenant: string, user: string) => {
    const t = tenants[tenant]!;
    const id = engineUserId(t, user);
    const s = await openPulsarSession(handles.sql, { user, role: "owner", tenant, guest: false }, AUTH_SECRET, new Date(), {
      orgId: t.orgId, spaceId: t.spaceId, userId: id, userPrefix: t.userPrefix, platform: t.platform,
    });
    people[tenant] = { id, bearer: s.bearer };
    return id;
  };
  /** A business that is signing up: its owner talks to the Stick of that chat, and nothing is finished yet. */
  const beginSignUp = async (tenant: string) => {
    const site = `${tenant}.usesticks.com`;
    const { stickId } = await startOnboardingSession(handles.sql, `onboarding-token-1149-${tenant}`, AUTH_SECRET, new Date(), { tenant, site, company: tenant, aiEnabled: true });
    tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY });
    chief[tenant] = stickId;
    return stickId;
  };
  const signUp = async (tenant: string) => keepAsChiefOfStaff(handles.sql, await beginSignUp(tenant), true);
  const hire = async (tenant: string, name: string, description: string, userId: string) => {
    const at = { id: randomUUID(), spaceId: tenants[tenant]!.spaceId, userId };
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, '', '#A97EFE', now(), now())`,
      [at.id, at.spaceId, userId, name, description],
    );
    await ensureStickSetup(handles.sql, at);
    return at.id;
  };

  const wake = async () => undefined;
  /** Everything the engine looks at every 15 minutes. Answers how much regular work it added, in every business. */
  const pass = async () => {
    const leads = await leadSticks(handles.sql);
    return (
      (await ensureMorningBrief(handles.sql, TZ, wake)) +
      (await ensureWeeklyReview(handles.sql, TZ, wake)) +
      (await ensureMarketWatchRoutines(handles.sql, leads, TZ, wake)) +
      (await ensurePersonalizeOffer(handles.sql, TZ, wake)) +
      (await syncRhythm(handles.sql, leads, async () => staff, async () => "done", TZ, wake)).added
    );
  };
  const work = (tenant: string) => prisma.routine.findMany({ where: { spaceId: tenants[tenant]!.spaceId }, orderBy: { name: "asc" } });
  const names = async (tenant: string) => (await work(tenant)).map((r) => r.name).sort();
  const named = async (tenant: string, name: string) => (await work(tenant)).find((r) => r.name === name)!;
  /** What the app does for this business's owner. */
  const app = async (tenant: string, procedure: string, json: unknown) => {
    const res = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${people[tenant]!.bearer}`, "x-rakazo-space-id": tenants[tenant]!.spaceId },
      body: JSON.stringify({ json }),
    });
    expect(res.status, `${procedure}: ${await res.clone().text()}`).toBe(200);
  };
  const nothing = async () => undefined;
  const toolDeps = () =>
    ({ prisma: handles.prisma, events: { append: nothing, notify: nothing, publishSpaceChange: nothing }, jobs: { enqueue: nothing, cancel: nothing } }) as never;
  const inChatWith = async (tenant: string) => {
    const botId = chief[tenant]!;
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId } });
    return { spaceId: tenants[tenant]!.spaceId, userId: people[tenant]!.id, botId, threadId: thread.id };
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-given-routines-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-given-routines-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    await signUp("acme");
    await signUp("globex");
    await signIn("acme", "ann@acme.co");
    await signIn("globex", "gugu@globex.co");
    tenants.hiredco = await registerTenant(handles.sql, { tenant: "hiredco", site: "hiredco.usesticks.com", company: "Hiredco", publicKey: PUBLIC_KEY });
    chief.hiredco = await hire("hiredco", "Mandy", "Chief of Staff", await signIn("hiredco", "zola@hired.co"));
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("every business gets it once, and a second look adds nothing", async () => {
    await pass();
    expect(await names("acme")).toEqual(EVERYTHING);
    expect(await names("globex")).toEqual(EVERYTHING);
    expect(await names("hiredco")).toEqual(EVERYTHING.filter((n) => n !== PERSONALIZE_NAME));
    expect(await pass()).toBe(0);
  });

  it("what an owner removes in the app stays removed, each of them, and another business keeps its own", async () => {
    for (const routine of await work("acme")) await app("acme", "routines/remove", { routineId: routine.id });
    expect(await names("acme")).toEqual([]);
    await pass();
    await pass();
    expect(await names("acme")).toEqual([]);
    expect(await names("globex")).toEqual(EVERYTHING);
  });

  it("asked for again in the chat it is back, once, as the owner wants it, and cancelled there it stays away", async () => {
    const at = await inChatWith("acme");
    const ask = () =>
      runAsTenant(at, () => createScheduleFromTool(toolDeps(), { ...at, name: BRIEF_NAME, prompt: "Three lines on today.", timezone: TZ, schedule: { cron: "0 7 * * 1-5" } }));
    expect(await ask()).not.toHaveProperty("error");
    await pass();
    expect((await work("acme")).map((r) => [r.name, r.prompt, r.crons, r.active])).toEqual([[BRIEF_NAME, "Three lines on today.", ["0 7 * * 1-5"], true]]);
    expect(await runAsTenant(at, () => cancelScheduleFromTool(toolDeps(), { ...at, threadId: undefined, name: BRIEF_NAME } as never))).toMatchObject({ ok: true });
    await pass();
    expect(await names("acme")).toEqual([]);
  });

  it("the invite to personalise a Stick comes once, also after it ran and upstream took it away", async () => {
    const invite = await named("globex", PERSONALIZE_NAME);
    await prisma.routine.update({ where: { id: invite.id }, data: { active: false, nextRunAt: null, lastRunAt: new Date() } });
    const ran = { spaceId: invite.spaceId, routineId: invite.id, userId: invite.userId };
    expect(await runAsTenant({ spaceId: ran.spaceId, userId: ran.userId }, () => deleteSpentRoutine(toolDeps(), ran))).toBe(true);
    await pass();
    expect(await names("globex")).not.toContain(PERSONALIZE_NAME);
  });

  it("the Stick that leads after it doesn't bring back what was removed, and gets the rest", async () => {
    await app("globex", "routines/remove", { routineId: (await named("globex", BRIEF_NAME)).id });
    const next = await hire("globex", "Thandi", "Customer care", people.globex!.id);
    await handles.sql(`UPDATE bots SET "archivedAt" = now() WHERE id = $1`, [chief.globex]);
    await pass();
    await pass();
    const hers = (await prisma.routine.findMany({ where: { botId: next } })).map((r) => r.name).sort();
    expect(hers).toEqual([REVIEW_NAME, ...MEETINGS.map((m) => m.name)].sort());
    await handles.sql(`UPDATE bots SET "archivedAt" = NULL WHERE id = $1`, [chief.globex]);
  });

  it("one the owner renames gets no second one beside it, still goes with headcount and still opens no mail unasked", async () => {
    const [brief, huddle] = [await named("hiredco", BRIEF_NAME), await named("hiredco", HUDDLE)];
    await app("hiredco", "routines/update", { routineId: brief.id, name: "My day" });
    await app("hiredco", "routines/update", { routineId: huddle.id, name: "Stand-up" });
    await pass();
    const today = await names("hiredco");
    expect(today).toHaveLength(EVERYTHING.length - 1);
    expect(today).toEqual(expect.arrayContaining(["My day", "Stand-up"]));
    const caller = await callerFor(handles.sql, chief.hiredco!, { userId: people.hiredco!.id, routineId: brief.id });
    expect([caller?.covers("gmail_search"), caller?.covers("xero_list_invoices")]).toEqual([false, true]);
    const on = async () => (await prisma.routine.findUniqueOrThrow({ where: { id: huddle.id } })).active;
    staff = 2;
    await pass();
    expect(await on()).toBe(false);
    staff = 6;
    await pass();
    expect(await on()).toBe(true);
  });

  it("one from before this was written down counts as given, and the note moves with its business", async () => {
    await handles.sql(`DELETE FROM sticks_given_routines WHERE bot_id = $1`, [chief.hiredco]);
    const review = await named("hiredco", REVIEW_NAME);
    await pass();
    expect((await named("hiredco", REVIEW_NAME)).id).toBe(review.id);
    await app("hiredco", "routines/remove", { routineId: review.id });
    await pass();
    expect(await names("hiredco")).not.toContain(REVIEW_NAME);
    const { rows } = await exportEngineRows(handles.sql, tenants.hiredco!.orgId, {});
    expect(rows.sticks_given_routines).toContainEqual(expect.objectContaining({ bot_id: chief.hiredco, name: REVIEW_NAME, routine_id: review.id }));
    expect(rows.sticks_given_routines!.every((r) => r.bot_id !== chief.acme && r.bot_id !== chief.globex)).toBe(true);
  });

  it("two looks at the same moment give one", async () => {
    tenants.newco = await registerTenant(handles.sql, { tenant: "newco", site: "newco.usesticks.com", company: "Newco", publicKey: PUBLIC_KEY });
    await hire("newco", "Lebo", "Chief of Staff", await signIn("newco", "noma@newco.co"));
    const added = await Promise.all([1, 2, 3, 4].map(() => ensureMorningBrief(handles.sql, TZ, wake)));
    expect(added.reduce((a, b) => a + b)).toBe(1);
    expect(await names("newco")).toEqual([BRIEF_NAME]);
  });

  // ---- who leads once the chief of staff is archived (agent queue item 1152) --------------------------

  const LEADING = [BRIEF_NAME, REVIEW_NAME, ...MEETINGS.map((m) => m.name)].sort();
  const leadOf = async (tenant: string) => (await leadSticks(handles.sql)).find((l) => l.spaceId === tenants[tenant]!.spaceId)?.id;
  /** The regular work of a Stick that is on. */
  const works = async (botId: string) => (await prisma.routine.findMany({ where: { botId, active: true } })).map((r) => r.name).sort();
  const watchOf = async (tenant: string) => (await prisma.bot.findFirstOrThrow({ where: { spawnKey: `sticks-market-watch:${tenants[tenant]!.spaceId}` } })).id;
  let thandi = "";

  it("the first Stick somebody hired leads next, never one the platform made for another job", async () => {
    await signUp("initech");
    const ann = await signIn("initech", "ann@initech.co");
    await pass();
    expect(await leadOf("initech")).toBe(chief.initech);
    await ensureOwnerPa(handles.sql, tenants.initech!.spaceId, ann);
    thandi = await hire("initech", "Thandi", "Customer care", ann);
    const watch = await watchOf("initech");
    await app("initech", "bots/archive", { botId: chief.initech });
    await pass();
    expect(await leadOf("initech")).toBe(thandi);
    expect(await works(thandi)).toEqual(LEADING);
    expect(await works(watch)).toEqual([MARKET_WATCH_ROUTINE]);
    expect([await mayEditPlan(handles.sql, thandi), await mayEditPlan(handles.sql, watch)]).toEqual([true, false]);
  });

  it("her brief opens her owner's mail no more than the chief of staff's did", async () => {
    const brief = await prisma.routine.findFirstOrThrow({ where: { botId: thandi, name: BRIEF_NAME } });
    const caller = await callerFor(handles.sql, thandi, { userId: people.initech!.id, routineId: brief.id });
    expect([caller?.covers("gmail_search"), caller?.covers("xero_list_invoices")]).toEqual([false, true]);
  });

  it("the chief of staff restored leads again: the brief comes once, from him", async () => {
    await app("initech", "bots/restore", { botId: chief.initech });
    await pass();
    expect(await leadOf("initech")).toBe(chief.initech);
    expect(await works(chief.initech!)).toEqual(expect.arrayContaining(LEADING));
    expect(await works(thandi)).toEqual([]);
    await pass();
    expect(await works(thandi)).toEqual([]);
  });

  it("archived once more she takes it over again, and with nobody left there is no brief", async () => {
    await app("initech", "bots/archive", { botId: chief.initech });
    await pass();
    expect(await works(thandi)).toEqual(LEADING);
    await app("initech", "bots/archive", { botId: thandi });
    await pass();
    expect(await leadOf("initech")).toBeUndefined();
    expect(await works(await watchOf("initech"))).toEqual([MARKET_WATCH_ROUTINE]);
  });

  it("a chief of staff hired after the others takes the lead, and an older brief comes back only when its owner says so", async () => {
    tenants.soloco = await registerTenant(handles.sql, { tenant: "soloco", site: "soloco.usesticks.com", company: "Soloco", publicKey: PUBLIC_KEY });
    const sam = await signIn("soloco", "sam@solo.co");
    const books = await hire("soloco", "Books", "Bookkeeper", sam);
    await pass();
    expect(await works(books)).toEqual(LEADING);
    const mandy = await hire("soloco", "Mandy", "Chief of Staff", sam);
    await pass();
    expect([await leadOf("soloco"), await works(mandy), await works(books)]).toEqual([mandy, LEADING, []]);
    const hers = await prisma.routine.findFirstOrThrow({ where: { botId: books, name: BRIEF_NAME } });
    await app("soloco", "routines/update", { routineId: hers.id, active: true });
    await pass();
    expect(await works(books)).toEqual([BRIEF_NAME]);
  });

  // ---- its schedule: every day, on the business's own clock (Ray 2026-12-27) ------------------------------

  /** As main's code left it: weekdays only, in UTC, and what was given not written down. */
  const asBefore = async (tenant: string) => {
    await handles.sql(`UPDATE routines SET crons = $2, "nextRunAt" = now() + interval '9 days' WHERE "botId" = $1 AND name = $3`, [chief[tenant], ["30 7 * * 1-5"], BRIEF_NAME]);
    await handles.sql(`UPDATE routines SET timezone = 'UTC' WHERE "botId" = $1`, [chief[tenant]]);
    await handles.sql(`DELETE FROM sticks_given_routines WHERE bot_id = $1`, [chief[tenant]]);
  };
  const scheduleOf = async (tenant: string, name: string) => {
    const r = await named(tenant, name);
    return [r.crons, r.timezone, r.active];
  };
  const localTime = (at: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);

  it("a brief from before comes at the weekend too and at 07:30 at home, all other work at its own time there", async () => {
    await signUp("umbrella");
    await signIn("umbrella", "uma@umbrella.co");
    await pass();
    await asBefore("umbrella");
    await pass();
    const all = (await work("umbrella")).filter((r) => r.botId === chief.umbrella && r.name !== PERSONALIZE_NAME);
    expect(all.map((r) => r.timezone)).toEqual(all.map(() => TZ));
    const brief = await named("umbrella", BRIEF_NAME);
    expect([brief.crons, localTime(brief.nextRunAt!)]).toEqual([["30 7 * * *"], "07:30"]);
    expect(brief.nextRunAt!.getTime() - Date.now()).toBeLessThan(25 * 3_600_000);
    expect(localTime((await named("umbrella", "Friday report")).nextRunAt!)).toBe("15:00");
    expect(localTime((await named("umbrella", REVIEW_NAME)).nextRunAt!)).toBe("07:00");
    expect((await work("umbrella")).filter((r) => r.name === BRIEF_NAME)).toHaveLength(1);
  });

  it("a time somebody picked stays, and so do a pause, a name and words of their own", async () => {
    await asBefore("umbrella");
    const id = (await named("umbrella", BRIEF_NAME)).id;
    await handles.sql(`UPDATE routines SET crons = $2 WHERE id = $1`, [id, ["0 6 * * 1-5"]]);
    await pass();
    expect(await scheduleOf("umbrella", BRIEF_NAME)).toEqual([["0 6 * * 1-5"], "UTC", true]);
    await asBefore("umbrella");
    await handles.sql(`UPDATE routines SET active = false, "nextRunAt" = NULL, name = 'My day', prompt = 'Three lines on today.' WHERE id = $1`, [id]);
    await handles.sql(`INSERT INTO sticks_given_routines (bot_id, name, routine_id) VALUES ($1, $2, $3)`, [chief.umbrella, BRIEF_NAME, id]);
    await pass();
    expect(await scheduleOf("umbrella", "My day")).toEqual([["30 7 * * *"], TZ, false]);
    expect(await named("umbrella", "My day")).toMatchObject({ prompt: "Three lines on today.", nextRunAt: null });
  });

  it("an owner who then wants weekdays only keeps that, and the clock follows the business when it moves", async () => {
    const id = (await named("umbrella", "My day")).id;
    await app("umbrella", "routines/update", { routineId: id, active: true });
    const lagos = async (z: string) => ensureMorningBrief(handles.sql, async () => z, wake);
    await lagos("Africa/Lagos");
    expect(await scheduleOf("umbrella", "My day")).toEqual([["30 7 * * *"], "Africa/Lagos", true]);
    await handles.sql(`UPDATE routines SET crons = $2 WHERE id = $1`, [id, ["30 7 * * 1-5"]]);
    await lagos(TZ);
    await lagos(TZ);
    expect(await scheduleOf("umbrella", "My day")).toEqual([["30 7 * * 1-5"], "Africa/Lagos", true]);
  });

  it("work an owner started from a card, and Waiting on replies, get the business's clock too", async () => {
    const [bot, user] = [chief.umbrella!, people.umbrella!.id];
    const spaceId = tenants.umbrella!.spaceId;
    const make = async (name: string, cron: string) => {
      const id = randomUUID();
      await handles.sql(
        `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, "nextRunAt", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, 'As told.', $6, 'UTC', true, true, now() + interval '1 day', now(), now())`,
        [id, spaceId, bot, (await prisma.bot.findUniqueOrThrow({ where: { id: bot } })).userId, name, [cron]],
      );
      return id;
    };
    const clock = async () => TZ;
    await offeredOnOwnClock(handles.sql, clock, wake); // makes the tables
    const [kept, moved] = [await make("Client enquiries", "0 9 * * 1-5"), await make("Weekly recap", "0 10 * * 5")];
    for (const id of [kept, moved]) await handles.sql(`INSERT INTO sticks_offered_routines (routine_id, bot_id, user_id, prompt) VALUES ($1, $2, $3, 'As told.')`, [id, bot, user]);
    const jobs = [{ name: "Client enquiries", days: ["mon", "tue", "wed", "thu", "fri"], time: "09:00", what: "I look." }, { name: "Weekly recap", days: ["fri"], time: "15:00", what: "I list." }];
    await handles.sql(`INSERT INTO sticks_routine_offers (id, bot_id, user_id, app, jobs, timezone, decision) VALUES ('o1', $1, $2, 'gmail', $3::jsonb, 'UTC', 'start')`, [bot, user, JSON.stringify(jobs)]);
    expect(await offeredOnOwnClock(handles.sql, clock, wake)).toBe(1);
    expect(await offeredOnOwnClock(handles.sql, clock, wake)).toBe(0);
    expect(await scheduleOf("umbrella", "Client enquiries")).toEqual([["0 9 * * 1-5"], TZ, true]);
    // The owner moved the other one to 10:00 themselves.
    expect(await scheduleOf("umbrella", "Weekly recap")).toEqual([["0 10 * * 5"], "UTC", true]);
  });

  // ---- a business that is still signing up (agent queue item 1153) --------------------------------------

  it("a sign-up that nobody finishes gets none of it and runs nothing, and all of it once it is finished", async () => {
    const stick = await beginSignUp("halfway");
    await pass();
    const given = await work("halfway");
    // What it was given is run now, as the engine's own schedule would on its morning.
    const now = new Date(Date.now() + 1_000);
    for (const r of given) {
      await prisma.routine.update({ where: { id: r.id }, data: { nextRunAt: now } });
      await handles.jobs.enqueue(routineWakeupJob(r.id, now));
    }
    if (given.length) await new Promise((done) => setTimeout(done, 20_000));
    const runs = await prisma.run.findMany({ where: { spaceId: tenants.halfway!.spaceId, trigger: "routine" } });
    const ran = [...new Set(runs.map((run) => given.find((r) => r.id === run.routineId)?.name))].sort();
    expect({ given: given.map((r) => r.name), ran }).toEqual({ given: [], ran: [] });
    expect(await prisma.bot.findMany({ where: { spaceId: tenants.halfway!.spaceId }, select: { id: true } })).toEqual([{ id: stick }]);
    await keepAsChiefOfStaff(handles.sql, stick, true);
    await pass();
    expect((await work("halfway")).filter((r) => r.active).map((r) => r.name).sort()).toEqual(EVERYTHING);
    expect(await leadOf("halfway")).toBe(stick);
  }, 60_000);

  it("one that had it from before stops, also its market check, and goes on with the same ones once finished", async () => {
    // As main's code left it, before what the engine gives was written down.
    const id = await beginSignUp("older");
    const { spaceId, userId } = await prisma.bot.findUniqueOrThrow({ where: { id } });
    const stick = { id, spaceId, userId };
    const gift = (name: string, leads: boolean) => ({ name, prompt: "As before.", cron: "30 7 * * 1-5", timezone: TZ, notify: true, leads });
    const brief = await giveRoutine(handles.sql, stick, gift(BRIEF_NAME, true), wake, new Date());
    const watch = await ensureMarketWatch(handles.sql, stick);
    const check = await giveRoutine(handles.sql, { ...stick, id: watch }, gift(MARKET_WATCH_ROUTINE, false), wake, new Date());
    await handles.sql(`DELETE FROM sticks_given_routines WHERE bot_id = ANY($1)`, [[id, watch]]);
    await pass();
    await pass();
    expect((await work("older")).map((r) => [r.name, r.active, r.nextRunAt])).toEqual([[MARKET_WATCH_ROUTINE, false, null], [BRIEF_NAME, false, null]]);
    // Another business's market check is as it was.
    expect(await works(await watchOf("initech"))).toEqual([MARKET_WATCH_ROUTINE]);
    await keepAsChiefOfStaff(handles.sql, id, true);
    await pass();
    const after = await work("older");
    expect(after.filter((r) => r.active).map((r) => r.name).sort()).toEqual(EVERYTHING);
    expect([BRIEF_NAME, MARKET_WATCH_ROUTINE].map((name) => after.find((r) => r.name === name)?.id)).toEqual([brief.id, check.id]);
    // One that its owner pauses stays paused.
    await handles.sql(`UPDATE routines SET active = false, "nextRunAt" = NULL WHERE id = $1`, [check.id]);
    await pass();
    expect(await works(watch)).toEqual([]);
  });
});
