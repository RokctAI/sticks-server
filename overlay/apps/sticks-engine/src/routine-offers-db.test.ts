import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { defaultCompanyHours } from "./duty.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { askOnConnect, collectRoutineOffers, offerPath, type OfferDeps, openRoutineOffer, REASK_DAYS, type RoutineOffer, type Stick } from "./routine-offers.js";
import { prismaStickNotes } from "./stick-notes.js";

// Queue item 298 on a real Postgres with the engine's own tables, routes and login: connecting email makes the Stick
// it suits post one offer, and the routine exists only after the owner says start. Pulsar's answer is a stand-in.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0298";
const TZ = "Africa/Johannesburg";
const label = () => "Gmail";

describe("regular work offered on connect, on a real database (queue item 298)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let cookie = "";
  let chief: Stick;
  let care: Stick;
  let connected: boolean | undefined = false;
  let asked: Array<{ stick: string; prompt: string }> = [];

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
  const asPerson = (path: string, body?: unknown, who = cookie) =>
    handles.app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", cookie: who, origin: ORIGIN },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const make = async (name: string, description: string): Promise<Stick> => {
    const { id } = await rpc<{ id: string }>("bots/create", { name, title: name, description, instructions: "" });
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id } });
    return { id, spaceId: bot.spaceId, userId: bot.userId };
  };
  const deps = (): OfferDeps => ({
    query: handles.sql,
    leads: async () => [chief],
    apps: ["gmail"],
    label,
    owners: async (lead) => [{ userId: lead.userId, name: "Offers tester" }],
    connected: async () => connected,
    startStick: async (stick, prompt) => void asked.push({ stick: stick.id, prompt }),
  });
  /** The way a Stick's memory tool keeps it: encrypted at rest. */
  const writeNote = async (stick: Stick, content: string) => {
    const at = { botId: stick.id, scope: "bot", path: offerPath("gmail", stick.userId) } as const;
    const there = await prisma.memoryDocument.findFirst({ where: at });
    if (there) await prisma.memoryDocument.update({ where: { id: there.id }, data: { content } });
    else await prisma.memoryDocument.create({ data: { ...at, spaceId: stick.spaceId, userId: stick.userId, content } });
    const raw = (await handles.sql(`SELECT content FROM memory_documents WHERE "botId" = $1 AND path = $2`, [stick.id, at.path])) as Array<{ content: string }>;
    expect(raw[0]!.content).not.toBe(content);
  };
  const collect = () => collectRoutineOffers(handles.sql, prismaStickNotes(handles.prisma, (fn) => runAsSystem("test", fn)), async () => defaultCompanyHours(TZ), TZ);
  const routinesOf = (stick: Stick) => prisma.routine.findMany({ where: { botId: stick.id, prompt: { startsWith: "Regular work your owner said yes to" } } });

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-offers-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-offers-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `offers-${Date.now()}@sticks.test`, password: "test-password-123", name: "Offers tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
    chief = await make("Naledi", "Chief of staff");
    care = await make("Thandi", "Customer care");
    // The answer route belongs to a business: this person's organization and space, as a registered tenant.
    const org = (await handles.sql(`SELECT "organizationId" AS id FROM spaces WHERE id = $1`, [chief.spaceId])) as Array<{ id: string }>;
    await handles.sql(`INSERT INTO sticks_tenants (tenant, site, org_id, space_id, public_key, user_prefix) VALUES ('acme', 'acme.usesticks.com', $1, $2, 'test', 'acme')`, [org[0]!.id, chief.spaceId]);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    if (secrets) await rm(secrets, { recursive: true, force: true });
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("asks nobody while nothing is connected or Pulsar does not say, then the Stick email suits, once", async () => {
    expect(await askOnConnect(deps())).toBe(0);
    connected = undefined;
    expect(await askOnConnect(deps())).toBe(0);
    connected = true;
    expect(await askOnConnect(deps())).toBe(1);
    expect(asked.map((a) => a.stick)).toEqual([care.id]);
    expect(asked[0]!.prompt).toContain(offerPath("gmail", care.userId));
    expect(await askOnConnect(deps())).toBe(0);
  });

  it("an app connected long before the first look raises nothing", async () => {
    const quiet = await prisma.space.findUniqueOrThrow({ where: { id: chief.spaceId } });
    await handles.sql(`DELETE FROM sticks_owner_apps WHERE space_id = $1`, [chief.spaceId]);
    expect(await askOnConnect(deps(), new Date(quiet.createdAt.getTime() + 3 * 86_400_000))).toBe(0);
  });

  it("the note becomes one card and is cleared; no routine exists before the owner's answer", async () => {
    await writeNote(care, "- Client enquiries | weekdays 07:00 | I draft replies to new client emails.\n- Weekly recap | fri 15:00 | I list clients still waiting.");
    expect(await collect()).toBe(1);
    expect(await collect()).toBe(0);
    const { offer } = (await (await asPerson(`/internal/routine-offers?bot=${care.id}`)).json()) as { offer: RoutineOffer };
    expect(offer).toMatchObject({ botId: care.id, app: "gmail", label: "Gmail" });
    expect(offer.jobs.map((j) => `${j.name} ${j.time}`)).toEqual(["Client enquiries 08:00", "Weekly recap 15:00"]);
    expect(await routinesOf(care)).toHaveLength(0);
  });

  it("Start makes only the ticked job's routine, once; someone else cannot see or answer it", async () => {
    const { id } = (await openRoutineOffer(handles.sql, care.id, care.userId, label))!;
    expect((await asPerson(`/internal/routine-offers?bot=${care.id}`, undefined, "")).status).toBe(401);
    expect((await asPerson("/internal/routine-offers/answer", { id, decision: "start", jobs: [0] }, "")).status).toBe(401);
    expect((await asPerson("/internal/routine-offers/answer", { id, decision: "start" })).status).toBe(400);
    expect((await asPerson("/internal/routine-offers/answer", { id: "nothing", decision: "not_now" })).status).toBe(404);
    const res = await asPerson("/internal/routine-offers/answer", { id, decision: "start", jobs: [0] });
    expect(await res.json()).toEqual({ ok: true, started: 1 });
    const [made, ...more] = await routinesOf(care);
    expect(more).toHaveLength(0);
    expect(made).toMatchObject({ name: "Client enquiries", crons: ["0 8 * * 1-5"], timezone: TZ, active: true, userId: care.userId });
    expect(made!.prompt).toContain("I draft replies to new client emails.");
    expect(made!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(await (await asPerson("/internal/routine-offers/answer", { id, decision: "start", jobs: [0, 1] })).json()).toEqual({ ok: true, started: 0 });
    expect(await openRoutineOffer(handles.sql, care.id, care.userId, label)).toBeNull();
  });

  it("Not now makes nothing", async () => {
    await writeNote(care, "- Newsletter | mon 09:00 | I draft the newsletter.");
    expect(await collect()).toBe(1);
    const { id } = (await openRoutineOffer(handles.sql, care.id, care.userId, label))!;
    expect(await (await asPerson("/internal/routine-offers/answer", { id, decision: "not_now" })).json()).toEqual({ ok: true, started: 0 });
    expect(await routinesOf(care)).toHaveLength(1);
  });

  it("disconnecting takes the open card away, and a reconnect soon after does not ask again", async () => {
    asked = [];
    connected = false;
    await askOnConnect(deps());
    connected = true;
    expect(await askOnConnect(deps())).toBe(1);
    await writeNote(care, "- Newsletter | mon 09:00 | I draft the newsletter.");
    expect(await collect()).toBe(1);
    connected = false;
    await askOnConnect(deps());
    expect(await openRoutineOffer(handles.sql, care.id, care.userId, label)).toBeNull();
    connected = true;
    expect(await askOnConnect(deps())).toBe(0);
    connected = false;
    await askOnConnect(deps());
    connected = true;
    expect(await askOnConnect(deps(), new Date(Date.now() + (REASK_DAYS + 1) * 86_400_000))).toBe(1);
    expect(asked.map((a) => a.stick)).toEqual([care.id, care.id]);
  });

  it("a signed-in person gets their rules in plain words, and somebody signed out gets nothing (queue item 759)", async () => {
    const rules = [{ kind: "tool", value: "slack_post_message" }, { kind: "site", value: "sars.gov.za" }, { nothing: true }];
    const told = await asPerson("/internal/approval-rules/words", { rules });
    expect(await told.json()).toEqual({ words: ["Post a message on Slack", "The website sars.gov.za", ""] });
    expect(await (await asPerson("/internal/approval-rules/words", {})).json()).toEqual({ words: [] });
    expect((await asPerson("/internal/approval-rules/words", { rules }, "")).status).toBe(401);
  });
});
