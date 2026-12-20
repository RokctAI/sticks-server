import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routineGates } from "../../../packages/adapters/src/runs/assembly/run-routines.ts";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { defaultCompanyHours } from "./duty.js";
import { type EngineHandles, startEngine } from "./engine.js";

// Company working hours (Ray 2026-12-20: "Other sticks have to get working hours from company working hours"), on a real
// Postgres with the engine's own tables, routes and login: an ordinary Stick follows the business's hours once they are
// set, the chief of staff stays on, a Stick set to always on keeps that, and only the chief of staff or the owner may
// set the business's hours.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0107";
const MON_10 = new Date("2026-11-23T08:00:00Z"); // Monday 10:00 in Johannesburg
const MON_19 = new Date("2026-11-23T17:00:00Z"); // Monday 19:00 in Johannesburg

describe("company working hours on a real database (queue item 107)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let cookie = "";
  let worker = "";
  let chief = "";
  let preset = "";
  let spaceId = "";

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
  const asPerson = (path: string, body?: unknown) =>
    handles.app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const asStick = (body: unknown) =>
    handles.app.request("/internal/duty", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: ["Bearer", ENGINE_SECRET].join(" ") },
      body: JSON.stringify(body),
    });
  /** Every routine gate the engine set up, asked the way upstream's wakeRoutine asks them. */
  const gatesAllow = async (botId: string, due: Date) => {
    for (const gate of routineGates) if (!(await gate({ id: `r-${botId}`, botId, spaceId }, due))) return false;
    return true;
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-hours-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-hours-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `hours-${Date.now()}@sticks.test`, password: "test-password-123", name: "Hours tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
    worker = (await rpc<{ id: string }>("bots/create", { name: "Thandi", title: "Thandi", description: "Bookkeeper", instructions: "" })).id;
    chief = (await rpc<{ id: string }>("bots/create", { name: "Naledi", title: "Naledi", description: "Chief of staff", instructions: "" })).id;
    preset = (await rpc<{ id: string }>("bots/create", { name: "Sipho", title: "Sipho", description: "Reliability engineer", instructions: "" })).id;
    spaceId = (await prisma.bot.findUniqueOrThrow({ where: { id: worker } })).spaceId;
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    if (secrets) await rm(secrets, { recursive: true, force: true });
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("changes nothing while the business has no hours: every Stick stays on duty", async () => {
    const res = await asPerson("/internal/company/hours");
    expect(await res.json()).toEqual({ hours: null, source: null, overtime_minutes: 120 });
    expect(await gatesAllow(worker, MON_19)).toBe(true);
    const duty = (await (await asPerson(`/internal/duty?stick=${worker}`)).json()) as { hours_from: string; on_duty: boolean };
    expect(duty).toMatchObject({ hours_from: "none", on_duty: true });
  });

  it("a Stick set up to stay on keeps that once the business has hours", async () => {
    const res = await asPerson("/internal/duty", { stick_id: preset, always_on: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ hours_from: "always", on_duty: true });
  });

  it("only the chief of staff, or the owner, sets the business's hours", async () => {
    const week = defaultCompanyHours("Africa/Johannesburg");
    expect((await asStick({ stick_id: worker, company_hours: week })).status).toBe(403);
    const byChief = await asStick({ stick_id: chief, company_hours: week });
    expect(byChief.status).toBe(200);
    expect(await byChief.json()).toMatchObject({ stick: chief, hours_from: "none", company_hours: week });
    const read = (await (await asPerson("/internal/company/hours")).json()) as { hours: unknown; source: string };
    expect(read).toEqual({ hours: week, source: "owner", overtime_minutes: 120 });
    expect((await asPerson("/internal/company/hours", { hours: { tz: "Mars/Base", days: {} } })).status).toBe(400);
    expect((await asPerson("/internal/company/hours", { hours: week })).status).toBe(200);
    // The overtime limit (overtime.ts): the business may set its own, in whole minutes.
    expect((await asPerson("/internal/company/hours", { overtime_minutes: 1.5 })).status).toBe(400);
    expect(await (await asPerson("/internal/company/hours", { overtime_minutes: 90 })).json()).toMatchObject({ overtime_minutes: 90 });
    expect(await (await asPerson("/internal/company/hours", { overtime_minutes: null })).json()).toMatchObject({ overtime_minutes: 120 });
  });

  it("then an ordinary Stick rests outside them; the chief of staff and the preset Stick stay on", async () => {
    expect(await gatesAllow(worker, MON_10)).toBe(true);
    expect(await gatesAllow(worker, MON_19)).toBe(false);
    expect(await gatesAllow(chief, MON_19)).toBe(true);
    expect(await gatesAllow(preset, MON_19)).toBe(true);
    const duty = (await (await asPerson(`/internal/duty?stick=${worker}`)).json()) as { hours_from: string; hours: { tz: string } };
    expect(duty.hours_from).toBe("company");
    expect(duty.hours.tz).toBe("Africa/Johannesburg");
  });

  it("overtime is written down per Stick and shown to the owner", async () => {
    const res = await asPerson(`/internal/overtime?stick=${worker}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ overtime: [] });
    expect((await asPerson("/internal/overtime")).status).toBe(200);
  });

  it("a Stick's own hours win over the company's, and hours:null gives the company's back", async () => {
    const own = { tz: "Africa/Johannesburg", days: { mon: [["18:00", "24:00"]] } };
    expect((await asPerson("/internal/duty", { stick_id: worker, hours: own })).status).toBe(200);
    expect(await gatesAllow(worker, MON_19)).toBe(true);
    expect(await gatesAllow(worker, MON_10)).toBe(false);
    await asPerson("/internal/duty", { stick_id: worker, hours: null });
    expect(await gatesAllow(worker, MON_19)).toBe(false);
    expect(await gatesAllow(worker, MON_10)).toBe(true);
  });
});
