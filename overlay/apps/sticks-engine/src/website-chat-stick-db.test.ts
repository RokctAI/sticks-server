import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { ensurePresetTeam, presetMemberId } from "./preset-teams.js";
import { jobAccess } from "./record-access.js";
import { registerTenant, type Tenant } from "./tenants.js";
import { CHAT_STICK_ROLE, chatStick } from "./website-chat-stick.js";

// Ray 2026-12-28: "Website chat doesn't have dedicated stick?". On a real Postgres with the engine's own routes: switching
// the chat on gives the business its own Customer care Stick, once; a team that has somebody for visitors uses that one.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1050";
const AUTH_SECRET = "auth-secret-for-tests-" + "1050-1050-1050";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

type Row = { id: string; name: string; description: string; spawnKey: string | null; parentBotId: string | null; spaceId: string; userId: string };

describe("the Stick of a website chat", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  const tenants: Record<string, Tenant> = {};
  const chief: Record<string, string> = {};

  const signUp = async (tenant: string, finished = true) => {
    const site = `${tenant}.usesticks.com`;
    const { stickId } = await startOnboardingSession(handles.sql, `onboarding-token-1050-${tenant}`, AUTH_SECRET, new Date(), { tenant, site, company: tenant, aiEnabled: true });
    tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY });
    chief[tenant] = stickId;
    if (finished) await keepAsChiefOfStaff(handles.sql, stickId, true);
  };
  const team = async (tenant: string) =>
    (await handles.sql(
      `SELECT id, name, description, "spawnKey", "parentBotId", "spaceId", "userId" FROM bots WHERE "spaceId" = $1 AND "archivedAt" IS NULL ORDER BY "createdAt", id`,
      [tenants[tenant]!.spaceId],
    )) as Row[];
  const care = async (tenant: string) => (await team(tenant)).filter((s) => s.description.startsWith(CHAT_STICK_ROLE));
  const ask = async (body: object, secret = ENGINE_SECRET) => {
    const res = await handles.app.request("/internal/website-chat/stick", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { stick?: { id: string; name: string } | null; error?: string } };
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-chat-stick-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-chat-stick-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    await signUp("acme");
    await signUp("globex");
    await signUp("supacharge");
    await signUp("halfway", false);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("is made once, under the chief of staff, with a name of its own, and only in that business", async () => {
    expect(await care("acme")).toEqual([]);
    const { status, body } = await ask({ site: "acme.usesticks.com" });
    expect(status).toBe(200);
    const [stick, ...more] = await care("acme");
    expect(more).toEqual([]);
    expect(body.stick).toEqual({ id: stick!.id, name: stick!.name });
    expect(stick!.name).not.toBe(CHAT_STICK_ROLE);
    expect(stick!.parentBotId).toBe(chief.acme);
    // It can be talked to like any other: a chat and a computer.
    expect(await handles.sql(`SELECT 1 FROM threads t JOIN bots b ON b.id = t."botId" WHERE b.id = $1 AND b."computerId" IS NOT NULL`, [stick!.id])).toHaveLength(1);
    expect(await care("globex")).toEqual([]);

    // Again, and twice at the same moment: the same one.
    const again = await Promise.all([ask({ site: "acme.usesticks.com" }), ask({ site: "acme.usesticks.com", stick: stick!.id })]);
    expect(again.map((a) => a.body.stick?.id)).toEqual([stick!.id, stick!.id]);
    expect(await care("acme")).toHaveLength(1);
  });

  it("two presses in the same second in a new business make one", async () => {
    const both = await Promise.all([ask({ site: "globex.usesticks.com" }), ask({ site: "globex.usesticks.com" })]);
    expect(new Set(both.map((b) => b.body.stick?.id)).size).toBe(1);
    expect(await care("globex")).toHaveLength(1);
  });

  it("opens no records, and asks for none", async () => {
    const [stick] = await care("acme");
    expect(jobAccess(stick!)).toEqual({});
  });

  it("a Stick the owner picked stays, while it works there; another business's never answers", async () => {
    const [own] = await care("acme");
    const [other] = await care("globex");
    expect((await ask({ site: "acme.usesticks.com", stick: chief.acme })).body.stick?.id).toBe(chief.acme);
    expect((await ask({ site: "acme.usesticks.com", stick: other!.id })).body.stick?.id).toBe(own!.id);
    expect((await ask({ site: "acme.usesticks.com", stick: randomUUID() })).body.stick?.id).toBe(own!.id);
  });

  it("archived by the owner it comes back with the next switching on, as the same Stick", async () => {
    const [own] = await care("acme");
    await handles.sql(`UPDATE bots SET "archivedAt" = now() WHERE id = $1`, [own!.id]);
    expect(await care("acme")).toEqual([]);
    expect((await ask({ site: "acme.usesticks.com", stick: own!.id })).body.stick).toEqual({ id: own!.id, name: own!.name });
    expect(await care("acme")).toHaveLength(1);
  });

  it("Supacharge's own Stick for parents and students answers there", async () => {
    const t = tenants.supacharge!, lead = (await team("supacharge")).find((s) => s.id === chief.supacharge)!;
    await ensurePresetTeam(handles.sql, t, lead);
    expect((await ask({ site: "supacharge.usesticks.com" })).body.stick?.id).toBe(presetMemberId(t.spaceId, "support"));
    expect(await care("supacharge")).toEqual([]);
  });

  it("nobody leads a business that is still signing up: nothing is made there", async () => {
    expect((await ask({ site: "halfway.usesticks.com" })).body).toEqual({ stick: null });
    expect(await chatStick(handles.sql, tenants.halfway!)).toBeUndefined();
    expect(await care("halfway")).toEqual([]);
  });

  it("only Pulsar may ask, for a business that is there", async () => {
    expect((await ask({ site: "acme.usesticks.com" }, "wrong")).status).toBe(401);
    expect((await ask({ site: "nobody.usesticks.com" })).status).toBe(404);
    expect((await ask({})).status).toBe(404);
  });
});
