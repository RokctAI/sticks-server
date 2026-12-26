import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { spawnBot } from "../../../packages/adapters/src/bots/child-bots.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { businessCountry, saveLocale, UNKNOWN_LOCALE } from "./company-locale.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { ensureHubTeamSpace, ensureSeniorChiefOfStaff } from "./hub-team.js";
import { namesStick } from "./names-stick.js";
import { ensureOwnerPa } from "./owner-pa.js";
import { ensureStickGenders } from "./stick-genders.js";
import { addNames, freeNames, type Gender, genderIn, gendersOf, ourNames, takeName } from "./stick-names.js";
import { renameSecondEthan } from "./two-ethans.js";

// Ray 2026-12-24: no two Sticks share a name in any business; a name an owner types is theirs; a name can fit a man and a
// woman, but a Stick is one or the other. On a real Postgres, with the app's own calls.
const ORIGIN = "http://127.0.0.1:5173";
const PRONOUNS = /he\s*\/\s*him|she\s*\/\s*her/gi;

describe("every Stick has a name of its own", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  type Owner = { cookie: string; userId: string; spaceId: string; orgId: string };
  let ray: Owner;
  let other: Owner;

  const rpc = async <T>(who: Owner, procedure: string, json: unknown): Promise<T> => {
    const res = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: who.cookie, origin: ORIGIN },
      body: JSON.stringify({ json }),
    });
    const parsed = (await res.json()) as { json?: T; error?: { message?: string } };
    if (res.status >= 400 || parsed.error) throw new Error(`${procedure} ${res.status}: ${parsed.error?.message ?? ""}`);
    return parsed.json as T;
  };
  const signUp = async (name: string): Promise<Owner> => {
    const email = `${name}-${Date.now()}@sticks.test`;
    const res = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email, password: "test-password-123", name }),
    });
    expect(res.status).toBeLessThan(400);
    const cookie = sessionCookieHeader(res);
    // The first call makes the person's space, as the app's does.
    const probe = await handles.app.request("/rpc/bots/create", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ json: { name: `First of ${name}`, title: "", description: "Chief of Staff (She/her)", instructions: "" } }),
    });
    expect(probe.status).toBe(200);
    const [row] = (await handles.sql(
      `SELECT b."userId", b."spaceId", s."organizationId" AS "orgId" FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.name = $1`,
      [`First of ${name}`],
    )) as Array<Omit<Owner, "cookie">>;
    return { cookie, ...row! };
  };
  const typed = async (who: Owner, name: string, description = "Sales (He/him)") =>
    (await rpc<{ id: string }>(who, "bots/create", { name, title: "", description, instructions: `You are ${name}.` })).id;
  const stick = async (id: string) =>
    ((await handles.sql(`SELECT name, description, instructions FROM bots WHERE id = $1`, [id])) as Array<{ name: string; description: string; instructions: string }>)[0]!;
  const chiefOf = (who: Owner) => prisma.bot.findFirstOrThrow({ where: { spaceId: who.spaceId, parentBotId: null, name: { startsWith: "First of" } } });
  /** The run in which a Stick hires. */
  const runOf = async (botId: string): Promise<string> => {
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId } });
    const ids = { spaceId: thread.spaceId, userId: thread.userId, botId, threadId: thread.id };
    const task = await prisma.task.create({ data: { ...ids, prompt: "Hire.", status: "running" } });
    return (await prisma.run.create({ data: { ...ids, taskId: task.id, trigger: "user", status: "running", startedAt: new Date() } })).id;
  };
  /** What a Stick's spawn_bot does, in this person's space. */
  const hire = async (who: Owner, ask: { name: string; description: string; instructions?: string; ownersName?: boolean; runId?: string }) => {
    const chief = await chiefOf(who);
    const made = await spawnBot(
      { prisma, jobs: handles.jobs },
      { spawnedBy: { id: chief.id, name: chief.name, spaceId: who.spaceId, userId: who.userId }, ...ask, runId: ask.runId ?? (await runOf(chief.id)) },
    );
    if ("error" in made) throw new Error(made.error);
    return made;
  };
  const shared = async () =>
    (await handles.sql(`SELECT lower(name) AS name FROM bots WHERE name NOT LIKE 'First of%' GROUP BY 1 HAVING count(*) > 1`, [])) as Array<{ name: string }>;

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-names-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), "engine-secret-for-tests-" + "names");
    dataDir = await mkdtemp(join(tmpdir(), "sticks-names-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    ray = await signUp("ray");
    other = await signUp("other");
    expect(other.spaceId).not.toBe(ray.spaceId);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("the business's Ethan gets a new man's name once, and the hub's Ethan stays", async () => {
    const hub = await ensureHubTeamSpace(handles.sql, ray.orgId, ray.userId);
    const senior = await ensureSeniorChiefOfStaff(handles.sql, hub, ray.userId);
    await handles.sql(`UPDATE bots SET name = 'Ethan', description = 'Senior chief of staff (He/him)' WHERE id = $1`, [senior.id]);
    const ethan = await typed(ray, "Ethan");
    const theirs = await typed(other, "Ethan");
    // One made today is somebody's own choice.
    expect(await renameSecondEthan(handles.sql)).toEqual([]);
    await handles.sql(`UPDATE bots SET "createdAt" = '2026-12-20' WHERE id = ANY($1::text[])`, [[ethan, theirs]]);
    expect(await renameSecondEthan(handles.sql)).toEqual([ethan]);
    const now = await stick(ethan);
    expect(now.name).not.toBe("Ethan");
    expect(ourNames().filter((n) => n.gender === "man").map((n) => n.name)).toContain(now.name);
    expect(now).toEqual({ name: now.name, description: "Sales (He/him)", instructions: `You are ${now.name}.` });
    expect((await stick(senior.id)).name).toBe("Ethan");
    expect((await stick(theirs)).name).toBe("Ethan");
    // Once: the owner may call it Ethan again.
    await rpc(ray, "bots/update", { botId: ethan, name: "Ethan" });
    expect(await renameSecondEthan(handles.sql)).toEqual([]);
    expect((await stick(ethan)).name).toBe("Ethan");
    await handles.sql(`DELETE FROM bots WHERE id = ANY($1::text[])`, [[ethan, theirs]]);
  });

  it("a new Stick never gets a name that a Stick in any business has, also when many are made at once", async () => {
    // Taken by what another business's owner typed, in other letters, with a surname, or by a Stick that is put away.
    await typed(other, "thabo");
    await typed(other, "Sipho Dube");
    await handles.sql(`UPDATE bots SET "archivedAt" = now() WHERE id = $1`, [await typed(other, "Lwazi")]);
    await ensureOwnerPa(handles.sql, ray.spaceId, ray.userId);
    await ensureOwnerPa(handles.sql, other.spaceId, other.userId);
    const got = await Promise.all(Array.from({ length: 12 }, () => takeName(handles.sql, ray.userId, "man")));
    expect(new Set(got).size).toBe(12);
    for (const name of ["Thabo", "Sipho", "Lwazi", "Ethan"]) expect(got).not.toContain(name);
    expect(await shared()).toEqual([]);
    await handles.sql(`UPDATE sticks_names SET given_at = NULL`, []);
  });

  it("a Stick that a Stick makes keeps a free name, and gets another when it is taken or only its job", async () => {
    const free = await hire(ray, { name: "Nomvula", description: "Bookkeeper (She/her)", instructions: "You are Nomvula." });
    expect(free.name).toBe("Nomvula");
    const taken = await hire(other, { name: "Nomvula", description: "Sales\nSells (She/her)", instructions: "You are Nomvula, in sales." });
    expect(taken.name).not.toBe("Nomvula");
    expect(taken).toHaveProperty("note");
    expect(await stick(taken.botId)).toEqual({ name: taken.name, description: "Sales\nSells (She/her)", instructions: `You are ${taken.name}, in sales.` });
    const job = await hire(other, { name: "HR", description: "HR\nHires", instructions: "You are HR. Ask before you hire." });
    expect(job.name).not.toBe("HR");
    expect((await stick(job.botId)).instructions).toBe(`You are ${job.name}. Ask before you hire.`);
    expect(await shared()).toEqual([]);
  });

  it("a Stick made for a business in the United States gets a name from that list, the others as before", async () => {
    // Only names that stand in one country's list are free now.
    await handles.sql(`UPDATE sticks_names SET given_at = now() WHERE 'US' = ANY(countries) AND 'ZA' = ANY(countries)`, []);
    const country = async (name: string) =>
      ((await handles.sql(`SELECT countries FROM sticks_names WHERE key = $1`, [name.toLowerCase()])) as Array<{ countries: string[] }>)[0]?.countries;
    await saveLocale(handles.sql, (await chiefOf(other)).id, { ...UNKNOWN_LOCALE, country: "US" });
    expect(await businessCountry(handles.sql, other.spaceId)).toBe("US");
    expect(await businessCountry(handles.sql, ray.spaceId)).toBeNull();
    expect(await country((await hire(other, { name: "Driver", description: "Driver\nDrives" })).name)).toEqual(["US"]);
    expect(await country((await hire(ray, { name: "Driver", description: "Driver\nDrives" })).name)).toEqual(["ZA"]);
    await handles.sql(`UPDATE sticks_names SET given_at = NULL`, []);
    await handles.sql(`DELETE FROM sticks_locale`, []);
  });

  it("a hire that is tried again finds the Stick it made", async () => {
    const ask = { name: "Nomvula", description: "Driver (She/her)", runId: await runOf((await chiefOf(ray)).id) };
    const one = await hire(ray, ask);
    const two = await hire(ray, ask);
    expect(two).toMatchObject({ botId: one.botId, name: one.name, duplicate: true });
  });

  it("a name the owner chose stays, whoever has it", async () => {
    expect((await stick(await typed(ray, "Thabo"))).name).toBe("Thabo");
    expect((await hire(ray, { name: "Thabo", description: "Driver (He/him)", ownersName: true })).name).toBe("Thabo");
  });

  it("the Names Stick adds names, drops what is there, and the same name for the other gender makes it both", async () => {
    const before = await freeNames(handles.sql, "ZA");
    const answers = ["Sibusiso, man\nLerato, woman\nTumelo, man\nKagiso, both", "Tumelo, woman\nSibusiso, man", "Tumelo, man"];
    expect(await namesStick(handles.sql, async () => answers.shift() ?? "", "ZA")).toBe(3);
    const after = await freeNames(handles.sql, "ZA");
    expect([after.man - before.man, after.woman - before.woman]).toEqual([2, 1]);
    const genders = await gendersOf(handles.sql);
    expect([genders("Tumelo"), genders("Kagiso"), genders("Sibusiso")]).toEqual([["man", "woman"], ["man"], ["man"]]);
    // It is no row among the Sticks.
    expect((await handles.sql(`SELECT 1 FROM bots WHERE name ILIKE '%names%'`, [])) as unknown[]).toEqual([]);
  });

  it("a name in use can become one for both, and isn't given out while it is in use", async () => {
    const { name } = await hire(ray, { name: "Kamohelo", description: "Sales (He/him)" });
    expect(await addNames(handles.sql, "ZA", [{ name, gender: "man" }])).toBe(1);
    expect(await addNames(handles.sql, "ZA", [{ name, gender: "woman" }])).toBe(1);
    expect((await gendersOf(handles.sql))(name)).toEqual(["man", "woman"]);
    const all = await freeNames(handles.sql, "ZA");
    const got: string[] = [];
    for (let i = 0; i < all.woman; i += 1) got.push(await takeName(handles.sql, ray.userId, "woman"));
    expect(got).not.toContain(name);
    await handles.sql(`UPDATE sticks_names SET given_at = NULL`, []);
  });

  it("a Stick with a name for both is one of the two, in the engine and in what the app gets", async () => {
    // Every name fits both now.
    await handles.sql(`UPDATE sticks_names SET man = true, woman = true WHERE man OR woman`, []);
    const said: Array<[string, Gender | undefined]> = [["Clerk", undefined], ["Clerk (He/him) (She/her)", undefined], ["Clerk (he/him or she/her)", undefined], ["Clerk (He/him)", "man"], ["Clerk (She/her)", "woman"]];
    for (const [i, [description, gender]] of said.entries()) {
      const made = await hire(ray, { name: ["Mpho", "Kagiso", "Ayanda", "Rendani", "Palesa"][i]!, description });
      if (gender) expect(genderIn((await stick(made.botId)).description)).toBe(gender);
    }
    // One that stood with both from before.
    await handles.sql(`UPDATE bots SET description = 'Clerk (He/him) (She/her)' WHERE id = $1`, [(await hire(ray, { name: "Zinhle", description: "Clerk" })).botId]);
    await ensureStickGenders(handles.sql);
    const list = await rpc<Array<{ name: string; description: string }>>(ray, "bots/list", undefined);
    expect(list.length).toBeGreaterThan(6);
    for (const bot of list) {
      expect(bot.description.match(PRONOUNS), bot.name).toHaveLength(1);
      expect(genderIn(bot.description), bot.name).toBeDefined();
    }
  });

  it("with every name taken a Stick is still made, with a name its owner doesn't see twice", async () => {
    // Another business holds every name there is, but one of them this owner has too.
    const mine = (await handles.sql(`SELECT lower(name) AS key FROM bots WHERE "spaceId" IN (SELECT "spaceId" FROM space_members WHERE "userId" = $1)`, [ray.userId])) as Array<{ key: string }>;
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") SELECT 'all-' || key, $1, $2, name, 'Works (He/him)', '', '#A97EFE', now(), now() FROM sticks_names`,
      [other.spaceId, other.userId],
    );
    expect(await freeNames(handles.sql, "ZA")).toEqual({ man: 0, woman: 0 });
    const got = await takeName(handles.sql, ray.userId, "woman");
    expect(got).toBeTruthy();
    expect(mine.map((r) => r.key)).not.toContain(got.toLowerCase());
  });
});
