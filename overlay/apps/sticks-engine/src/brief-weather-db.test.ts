import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type BriefWeatherDeps, briefWeatherForRun, sayWeatherTown, setWeatherChoice } from "./brief-weather.js";
import { exportEngineRows } from "./engine-rows.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { BRIEF_NAME, ensureMorningBrief } from "./lead-stick.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { registerTenant, type Tenant } from "./tenants.js";

// Which town the brief's weather is for (Ray 2026-12-28: "Take from company address if no address or no town it ask"), on a
// real Postgres with the engine's own tables. Pulsar is a stand-in that knows two towns. All of it is made up.
const ORIGIN = "http://127.0.0.1:5173";
const ENGINE_SECRET = "engine-secret-for-tests-" + "weather"; // fixtures, not credentials
const AUTH_SECRET = "auth-secret-for-tests-" + "weather-weather";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const TOWNS: Record<string, string> = { musina: "Musina, South Africa", polokwane: "Polokwane, South Africa" };

describe("the town of the morning brief's weather", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let acme: Tenant;
  let chief: string;
  const chiefs: string[] = [];
  let address: string | undefined; // the town in the company address, as Pulsar reads it
  let down = false;
  const asked: Array<Record<string, unknown>> = [];

  const deps = (): BriefWeatherDeps => ({
    query: handles.sql,
    isChief: async (id) => chiefs.includes(id),
    pulsar: async (_bot, _cmd, payload) => {
      asked.push(payload);
      const name = (payload.place as string | undefined) ?? address;
      if (!name) return { block: null, reason: "no_town" };
      const town = TOWNS[name.split(",")[0]!.toLowerCase()];
      if (!town) return { block: null, reason: "town_not_found", town: name };
      if (down) return { block: null, reason: "no_forecast", town };
      return { block: { place: town.split(",")[0], day: "2026-12-29", icon: "sun", top_c: 38 }, town };
    },
  });
  /** One morning: a run of the brief that ends as given, and the note it got. */
  const morning = async (status: "completed" | "failed" = "completed", stick = chief) => {
    const r = await prisma.routine.findFirstOrThrow({ where: { botId: stick, name: BRIEF_NAME } });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: stick } });
    const at = { spaceId: r.spaceId, userId: r.userId, botId: r.botId, threadId: thread.id };
    const task = await prisma.task.create({ data: { ...at, status: "completed", prompt: r.prompt } });
    const run = await prisma.run.create({ data: { ...at, taskId: task.id, routineId: r.id, status: "running", trigger: "routine", startedAt: new Date() } });
    const note = await briefWeatherForRun(deps(), { runId: run.id, botId: stick, trigger: "routine" });
    await prisma.run.update({ where: { id: run.id }, data: { status, completedAt: new Date() } });
    return note;
  };
  const QUESTION = "Which town should I use for the weather?";

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-weather-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-weather-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    const { stickId } = await startOnboardingSession(handles.sql, "onboarding-token-weather-acme", AUTH_SECRET, new Date(), { tenant: "acme", site: "acme.usesticks.com", company: "acme", aiEnabled: true });
    acme = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "acme", publicKey: PUBLIC_KEY });
    await keepAsChiefOfStaff(handles.sql, stickId, true);
    chief = stickId;
    chiefs.push(chief);
    await ensureMorningBrief(handles.sql, "Africa/Johannesburg", async () => undefined);
  }, 240_000);
  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    for (const dir of [secrets, dataDir]) if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("another owner's chief brings none, and asks nothing, until it is switched on", async () => {
    expect(await morning()).toBeUndefined();
    expect(asked).toEqual([]);
    await setWeatherChoice(handles.sql, chief, "every_morning");
  });

  it("no address: asks once, again only when that brief failed, and not every morning", async () => {
    expect(await morning("failed")).toContain(QUESTION);
    expect(await morning()).toContain(QUESTION);
    expect(await morning()).toBeUndefined();
    expect(await morning()).toBeUndefined();
  });

  it("the company address, once it is there, needs no answer", async () => {
    address = "Polokwane";
    expect(await morning()).toContain('"place":"Polokwane"');
    expect(asked.at(-1)).toEqual({});
  });

  it("a town the owner names is looked up, kept, and comes before the address", async () => {
    expect(await sayWeatherTown(deps(), chief, "Nowhereville")).toEqual({ error: expect.stringContaining('No town called "Nowhereville"') });
    expect(await sayWeatherTown(deps(), chief, " musina ")).toEqual({ town: "Musina, South Africa", in_brief: true });
    expect(await morning()).toContain('"place":"Musina"');
    expect(asked.at(-1)).toEqual({ place: "Musina, South Africa" });
    const { rows } = await exportEngineRows(handles.sql, acme.orgId, {});
    expect(rows.sticks_weather_town).toMatchObject([{ org_id: acme.orgId, town: "Musina, South Africa" }]);
  });

  it("a forecast that can't be read is said, for the town it is about", async () => {
    down = true;
    expect(await morning()).toContain("I couldn't read today's weather for Musina, South Africa: the weather service gave no forecast.");
    down = false;
  });

  it("an empty name goes back to the address, and an address nobody finds is asked about", async () => {
    expect(await sayWeatherTown(deps(), chief, "")).toEqual({ town: null, in_brief: true });
    expect(await morning()).toContain('"place":"Polokwane"');
    address = "Plaas 7";
    expect(await morning()).toContain(`I couldn't find Plaas 7. ${QUESTION}`);
    expect(await morning()).toBeUndefined();
  });

  it("the duty route takes it from the chief of staff alone", async () => {
    const set = (body: object, secret = ENGINE_SECRET) =>
      handles.app.request("/internal/duty", { method: "POST", headers: { "content-type": "application/json", authorization: ["Bearer", secret].join(" ") }, body: JSON.stringify(body) });
    expect((await set({ stick_id: chief, weather_town: "Musina" }, "someone-else")).status).toBe(401);
    expect((await set({ stick_id: chief, weather_town: 7 })).status).toBe(400);
    expect((await set({ stick_id: chief, weather_town: "Musina" })).status).toBe(503); // this engine has no Pulsar to look it up at
    await handles.sql(`UPDATE bots SET "spawnKey" = NULL, description = 'Bookkeeper' WHERE id = $1`, [chief]);
    expect((await set({ stick_id: chief, weather_town: "Musina" })).status).toBe(403);
  });

  it("with a senior chief of staff and two more businesses, one Stick asks and the others say nothing", async () => {
    for (const name of ["globex", "initech"]) {
      const { stickId } = await startOnboardingSession(handles.sql, `onboarding-token-weather-${name}`, AUTH_SECRET, new Date(), { tenant: name, site: `${name}.usesticks.com`, company: name, aiEnabled: true });
      await registerTenant(handles.sql, { tenant: name, site: `${name}.usesticks.com`, company: name, publicKey: PUBLIC_KEY });
      await keepAsChiefOfStaff(handles.sql, stickId, true);
      chiefs.push(stickId);
    }
    await ensureMorningBrief(handles.sql, "Africa/Johannesburg", async () => undefined);
    await handles.sql(`UPDATE bots SET "spawnKey" = $2 WHERE id = $1`, [chief, SENIOR_CHIEF_SPAWN_KEY]);
    for (const table of ["sticks_weather_town", "sticks_brief_weather"]) await handles.sql(`DELETE FROM ${table}`);
    address = undefined;
    down = false;
    const notes = [];
    for (const stick of chiefs) notes.push(await morning("completed", stick));
    expect(notes).toHaveLength(3);
    expect(notes[0]).toContain(QUESTION);
    expect(notes.slice(1)).toEqual([undefined, undefined]);
  });
});
