import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { routineGates } from "../../../packages/adapters/src/runs/assembly/run-routines.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { answerRunInput } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { defaultCompanyHours, DutyStore, UNTIL_TOLD } from "./duty.js";
import { exportEngineRows } from "./engine-rows.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { BRIEF_NAME, ensureMorningBrief, SHAREHOLDER_BRIEF_START } from "./lead-stick.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { openPulsarSession } from "./pulsar-session.js";
import { FRIDAY_REPORT, syncRhythm } from "./rhythm.js";
import { ensureStickSetup } from "./stick-setup.js";
import { tenderAskStore } from "./tender-ask-store.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";
import { NOT_THIS_WEEKEND, SEND_IT, WeekendBrief } from "./weekend-brief.js";

// The question on Friday and what comes of it (Ray 2026-12-27), on a real Postgres with the engine's own tables, gates,
// answer hook and duty route. One business as a sign-up leaves it, whose Sticks belong to a stand-in that nobody signs in
// as, and one whose owner hired the Sticks. All people are made up; the calendar is January 2027.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "weekend";
const AUTH_SECRET = "auth-secret-for-tests-" + "weekend-weekend";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const TZ = "Africa/Johannesburg";
const FRI = new Date("2027-01-01T13:01:00Z"); // Friday 15:01 at home
const FRI_MORNING = new Date("2027-01-01T05:31:00Z");
const SAT = new Date("2027-01-02T05:30:00Z");
const SUN = new Date("2027-01-03T05:30:00Z");
const MON = new Date("2027-01-04T05:30:00Z");
const NEXT_SAT = new Date("2027-01-09T05:30:00Z");

describe("the morning brief at the weekend", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let weekend: WeekendBrief;
  const tenants: Record<string, Tenant> = {};
  const person: Record<string, string> = {};
  const chief: Record<string, string> = {};

  const signIn = async (tenant: string, user: string, role = "owner") => {
    const t = tenants[tenant]!;
    const id = engineUserId(t, user);
    await openPulsarSession(handles.sql, { user, role: role as "owner", tenant, guest: false }, AUTH_SECRET, new Date(), { orgId: t.orgId, spaceId: t.spaceId, userId: id, userPrefix: t.userPrefix, platform: t.platform });
    return id;
  };
  const routine = (tenant: string, name: string) => prisma.routine.findFirstOrThrow({ where: { botId: chief[tenant]!, name } });
  const gives = async (tenant: string, at: Date, name = BRIEF_NAME) => {
    const r = await routine(tenant, name);
    for (const gate of routineGates) if (!(await gate({ id: r.id, botId: r.botId, spaceId: r.spaceId }, at))) return false;
    return true;
  };
  /** A run of this regular work that ended well, and what the weekend does with it. */
  const ran = async (tenant: string, name: string, now: Date) => {
    const r = await routine(tenant, name);
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: r.botId } });
    const task = await prisma.task.create({ data: { spaceId: r.spaceId, userId: r.userId, botId: r.botId, threadId: thread.id, status: "completed", prompt: r.prompt } });
    const run = await prisma.run.create({
      data: { spaceId: r.spaceId, userId: r.userId, botId: r.botId, threadId: thread.id, taskId: task.id, routineId: r.id, status: "completed", trigger: "routine", startedAt: now, completedAt: now },
    });
    return { runId: run.id, asked: await weekend.afterRun({ runId: run.id, outcome: "completed" }, now) };
  };
  const cards = async (tenant: string) => {
    const messages = await prisma.message.findMany({ where: { botId: chief[tenant]!, role: "bot" }, orderBy: { seq: "asc" } });
    return messages.flatMap((m) => {
      const b = (m.blocks as Array<{ kind: string; text: string; detail?: string; status?: string; answer?: string; actions?: Array<{ id: string }> }>).find((x) => x.kind === "ask" && x.actions?.[0]?.id === SEND_IT.id);
      return b ? [{ messageId: m.id, runId: m.runId!, threadId: m.threadId, block: b }] : [];
    });
  };
  const press = async (tenant: string, answer: string, userId = person[tenant]!) => {
    const card = (await cards(tenant)).at(-1)!;
    return answerRunInput(handles.prisma, { spaceId: tenants[tenant]!.spaceId, threadId: card.threadId, runId: card.runId, messageId: card.messageId, answeredByUserId: userId, answer });
  };
  const setDuty = (tenant: string, body: object) =>
    handles.app.request("/internal/duty", { method: "POST", headers: { "content-type": "application/json", authorization: ["Bearer", ENGINE_SECRET].join(" ") }, body: JSON.stringify({ stick_id: chief[tenant], ...body }) });

  const reporting = new Set<string>();

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-weekend-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-weekend-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    const { stickId } = await startOnboardingSession(handles.sql, "onboarding-token-weekend-acme", AUTH_SECRET, new Date(), { tenant: "acme", site: "acme.usesticks.com", company: "acme", aiEnabled: true });
    tenants.acme = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "acme", publicKey: PUBLIC_KEY });
    chief.acme = await keepAsChiefOfStaff(handles.sql, stickId, true).then(() => stickId);
    person.acme = await signIn("acme", "ann@acme.co");
    // Here an ordinary Stick leads, which follows the business's hours: Monday to Friday, 08:00 to 17:00.
    tenants.hiredco = await registerTenant(handles.sql, { tenant: "hiredco", site: "hiredco.usesticks.com", company: "Hiredco", publicKey: PUBLIC_KEY });
    person.hiredco = await signIn("hiredco", "zola@hired.co");
    chief.hiredco = randomUUID();
    const at = { id: chief.hiredco, spaceId: tenants.hiredco.spaceId, userId: person.hiredco };
    await handles.sql(`INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Thandi', 'Customer care', '', '#A97EFE', now(), now())`, [at.id, at.spaceId, at.userId]);
    await ensureStickSetup(handles.sql, at);
    await new DutyStore(handles.sql).setCompanyHours(tenants.hiredco.orgId, defaultCompanyHours(TZ));
    const store = tenderAskStore({ prisma: handles.prisma, realtime: { publish: async () => undefined } as never, enqueue: async () => undefined });
    const { runAsSystem } = await import("../../../packages/db/src/database/row-security.ts");
    weekend = new WeekendBrief({
      query: handles.sql,
      postAsk: (stick, text, detail, actions, task) => runAsSystem("test", () => store.postAsk(stick, text, detail, undefined, { actions, task })),
      closeAsk: (a) => runAsSystem("test", () => store.closeAsk(a)),
      owns: async () => true,
      reports: async (stick) => reporting.has(stick),
    });
  }, 600_000);

  beforeEach(async () => {
    await handles.sql(`DELETE FROM sticks_weekend_brief`, []);
    const wake = async () => undefined;
    await ensureMorningBrief(handles.sql, TZ, wake);
    await syncRhythm(handles.sql, Object.keys(chief).map((t) => ({ id: chief[t]!, spaceId: tenants[t]!.spaceId, userId: person[t]! })), async () => 1, async () => "done", TZ, wake);
    await handles.sql(`UPDATE routines SET "nextRunAt" = $1 WHERE name = $2`, [FRI, FRIDAY_REPORT]);
  });

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("without an answer it comes on both days, also from a Stick that rests at the weekend; nothing else of that Stick does", async () => {
    for (const tenant of ["acme", "hiredco"]) expect([await gives(tenant, SAT), await gives(tenant, SUN), await gives(tenant, MON)], tenant).toEqual([true, true, true]);
    const report = await routine("hiredco", FRIDAY_REPORT);
    expect([await gives("hiredco", FRI, FRIDAY_REPORT), await gives("hiredco", SAT, FRIDAY_REPORT)]).toEqual([true, false]);
    expect(report.active).toBe(true);
  });

  it("a Stick that its owner sent off duty gives none", async () => {
    const duty = new DutyStore(handles.sql);
    await duty.setOff(chief.hiredco!, UNTIL_TOLD, "stop working");
    expect(await gives("hiredco", SAT)).toBe(false);
    await duty.setOff(chief.hiredco!, null, null);
    expect(await gives("hiredco", SAT)).toBe(true);
  });

  it("asks once, on a card after the Friday report and not after the brief of that morning", async () => {
    expect((await ran("acme", BRIEF_NAME, FRI_MORNING)).asked).toBe(false);
    expect((await ran("acme", FRIDAY_REPORT, FRI)).asked).toBe(true);
    expect((await ran("acme", FRIDAY_REPORT, FRI)).asked).toBe(false);
    const all = await cards("acme");
    expect(all).toHaveLength(1);
    expect(all[0]!.block).toMatchObject({ text: "Do you want the morning brief this weekend?", detail: "It comes on Saturday and Sunday at 07:30. If you don't answer, I send it.", status: "pending" });
  });

  it("doesn't ask a chief that reports to the senior one: it gives no brief of its own (weekly-briefing.ts)", async () => {
    reporting.add(chief.acme!);
    expect((await ran("acme", FRIDAY_REPORT, FRI)).asked).toBe(false);
    reporting.clear();
    expect((await ran("acme", FRIDAY_REPORT, FRI)).asked).toBe(true);
  });

  it("Not this weekend skips that Saturday and Sunday only, and the owner alone may say it", async () => {
    await ran("acme", FRIDAY_REPORT, FRI);
    await press("acme", NOT_THIS_WEEKEND.id, person.hiredco!);
    expect(await gives("acme", SAT)).toBe(true);
    expect(await press("acme", NOT_THIS_WEEKEND.id)).toBe(true);
    expect([await gives("acme", SAT), await gives("acme", SUN), await gives("acme", MON), await gives("acme", NEXT_SAT)]).toEqual([false, false, true, true]);
    expect(await gives("hiredco", SAT)).toBe(true);
    const card = (await cards("acme")).at(-1)!;
    expect(card.block).toMatchObject({ status: "answered", answer: NOT_THIS_WEEKEND.id });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: card.runId } })).status).toBe("completed");
  });

  it("a no in the chat counts: the Stick is told of the question, and its own word on it closes the card", async () => {
    const chat = { runId: "r", botId: chief.acme!, trigger: "user" };
    expect(await weekend.note(chat, FRI)).toBeUndefined();
    await ran("acme", FRIDAY_REPORT, FRI);
    expect(await weekend.note(chat, FRI)).toContain("without an answer it comes");
    expect(await weekend.note({ ...chat, trigger: "bot_message" }, FRI)).toBeUndefined();
    expect(await weekend.say(chief.acme!, "skip_sunday", FRI)).toEqual({ weekend: "2027-01-02", saturday: "comes", sunday: "skipped" });
    expect([await gives("acme", SAT), await gives("acme", SUN)]).toEqual([true, false]);
    expect((await cards("acme")).at(-1)!.block.status).toBe("answered");
    expect(await weekend.note(chat, SAT)).toContain("wants only Saturday's");
    // After all: both come again.
    expect(await weekend.say(chief.acme!, "send", SAT)).toEqual({ weekend: "2027-01-02", saturday: "comes", sunday: "comes" });
    expect(await gives("acme", SUN)).toBe(true);
    expect(await weekend.note(chat, MON)).toBeUndefined();
  });

  it("said earlier in the week, it is not asked again on Friday", async () => {
    await weekend.say(chief.acme!, "skip", new Date("2026-12-30T10:00:00Z"));
    expect((await ran("acme", FRIDAY_REPORT, FRI)).asked).toBe(false);
    expect(await gives("acme", SAT)).toBe(false);
  });

  it("the Stick's own tool writes it down, and a wrong word is refused", async () => {
    const res = await setDuty("acme", { weekend_brief: "skip" });
    expect(await res.json()).toMatchObject({ on_duty: true, weekend_brief: { saturday: "skipped", sunday: "skipped" } });
    expect((await setDuty("acme", { weekend_brief: "never" })).status).toBe(400);
    expect((await handles.sql(`SELECT bot_id, no_saturday, no_sunday FROM sticks_weekend_brief`, []))).toEqual([{ bot_id: chief.acme, no_saturday: true, no_sunday: true }]);
  });

  it("the question closes itself when Saturday's brief is due, and the brief comes", async () => {
    await ran("acme", FRIDAY_REPORT, FRI);
    await weekend.pass(new Date(SAT.getTime() - 60_000));
    expect((await cards("acme")).at(-1)!.block.status).toBe("pending");
    await weekend.pass(SAT);
    expect((await cards("acme")).at(-1)!.block).toMatchObject({ status: "answered", answer: "Not answered" });
    expect([await gives("acme", SAT), await gives("acme", SUN)]).toEqual([true, true]);
  });

  it("with no Friday report the question comes after Friday's brief, and not on another day", async () => {
    await handles.sql(`UPDATE routines SET active = false, "nextRunAt" = NULL WHERE name = $1 AND "botId" = $2`, [FRIDAY_REPORT, chief.hiredco]);
    expect((await ran("hiredco", BRIEF_NAME, new Date("2026-12-31T05:31:00Z"))).asked).toBe(false);
    expect((await ran("hiredco", BRIEF_NAME, FRI_MORNING)).asked).toBe(true);
    await handles.sql(`UPDATE routines SET active = true WHERE name = $1 AND "botId" = $2`, [FRIDAY_REPORT, chief.hiredco]);
  });

  it("nobody is asked about a brief that wouldn't come: weekdays only by its owner's wish, or paused", async () => {
    const id = (await routine("hiredco", BRIEF_NAME)).id;
    await handles.sql(`UPDATE routines SET crons = $2 WHERE id = $1`, [id, ["0 7 * * 1-5"]]);
    expect((await ran("hiredco", FRIDAY_REPORT, FRI)).asked).toBe(false);
    await handles.sql(`UPDATE routines SET crons = $2, active = false WHERE id = $1`, [id, ["30 7 * * *"]]);
    expect((await ran("hiredco", FRIDAY_REPORT, FRI)).asked).toBe(false);
    expect(await weekend.say(chief.hiredco!, "skip", FRI)).toHaveProperty("error");
    await handles.sql(`UPDATE routines SET active = true WHERE id = $1`, [id]);
  });

  it("on a day off the brief is told to start nothing, on a working day it is not", async () => {
    const { runId } = await ran("hiredco", BRIEF_NAME, SAT);
    const run = { runId, botId: chief.hiredco!, trigger: "routine" };
    expect(await weekend.note(run, SAT)).toContain("not a working day");
    expect(await weekend.note(run, MON)).toBeUndefined();
    const other = await ran("hiredco", FRIDAY_REPORT, SAT);
    expect(await weekend.note({ ...run, runId: other.runId }, SAT)).toBeUndefined();
  });

  it("a brief for shareholders stays on weekdays, and nobody is asked", async () => {
    const r = await routine("hiredco", BRIEF_NAME);
    await handles.sql(`UPDATE routines SET prompt = $2 WHERE id = $1`, [r.id, `${SHAREHOLDER_BRIEF_START} To them.`]);
    expect([await gives("hiredco", SAT), await gives("hiredco", MON)]).toEqual([false, true]);
    expect((await ran("hiredco", FRIDAY_REPORT, FRI)).asked).toBe(false);
    await handles.sql(`UPDATE routines SET prompt = $2 WHERE id = $1`, [r.id, r.prompt]);
  });

  it("what was said moves with its business, and only its own", async () => {
    await weekend.say(chief.acme!, "skip", FRI);
    await weekend.say(chief.hiredco!, "skip", FRI);
    const { rows } = await exportEngineRows(handles.sql, tenants.acme!.orgId, {});
    expect(rows.sticks_weekend_brief!.map((r) => r.bot_id)).toEqual([chief.acme]);
  });
});
