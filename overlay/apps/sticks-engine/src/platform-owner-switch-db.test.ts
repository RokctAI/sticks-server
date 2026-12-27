import { generateKeyPairSync, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { createPool } from "../../../packages/db/src/database/client.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { platformCallerOf } from "./platform-callers.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { sessionTokenFrom } from "./pulsar-session.js";
import type { NodeEnv } from "./serve.js";
import { renameTenant } from "./tenant-rename.js";
import { registerTenant } from "./tenants.js";

// Agent queue item 379, on a real Postgres: the platform's owner before, during and after the one-site switch. Today
// the hub's Pulsar signs them in as "Administrator". After it they sign in at the platform address by email, and Pulsar
// (core pulsar.engine_registration `_engine_person`) still names them "Administrator" in Sticks Platforms, with the
// platform address in the token. What the app asks for must be the same before the switch, after it, and after going
// back. A token that names them by email is a new person, which is what the first check here shows.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0379";
const AUTH_SECRET = "auth-secret-for-tests-" + "0379-0379-0379";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const PLATFORM = "platform.usesticks.com";
const HOME = "sp.usesticks.com";
const EMAIL = "owner@example.com";
const OWNER = "hub/Administrator";
type Token = { user: string; role: string; platform_site?: string };
const BEFORE: Token = { user: "Administrator", role: "Sticks Owner" };
const AFTER: Token = { user: "Administrator", role: "Sticks Owner", platform_site: PLATFORM };

describe("the platform's owner through the one-site switch (agent queue item 379)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let one: (text: string, values?: unknown[]) => Promise<unknown[]>;
  let closeOne: () => Promise<void>;
  let nonce = 0;

  /** Signs in with the token Pulsar signs; the session's bearer value and the engine user it belongs to. */
  const signIn = async (tenant: string, site: string, who: Token) => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant, ...who, exp: now + 300 }, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: site }, nowSeconds: now, nonce: `n${(nonce += 1)}`,
    });
    const front = pulsarFront(handles.app, {
      query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "",
      env: { STICKS_HUB_TEAM_SPACE: "1" }, engineSecret: () => ENGINE_SECRET,
    });
    const authorization = `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    const res = await front.fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization } }), {} as NodeEnv);
    expect(res.status).toBe(200);
    const bearer = ((await res.json()) as { token: string }).token;
    const raw = sessionTokenFrom(new Headers({ authorization: `Bearer ${bearer}` }))!;
    const rows = (await handles.sql(`SELECT "userId" FROM session WHERE token = $1`, [raw])) as Array<{ userId: string }>;
    return { bearer, raw, userId: rows[0]!.userId };
  };
  // A call with no input sends the body {} (the app's RemoteClient): the engine refuses {"json":null} for spaces/list.
  const rpc = async <T>(bearer: string, procedure: string, json?: unknown, space?: string): Promise<T> => {
    const res = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}`, origin: ORIGIN, ...(space ? { "x-rakazo-space-id": space } : {}) },
      body: JSON.stringify({ json }),
    });
    const parsed = (await res.json()) as { json?: T & { message?: string } };
    if (res.status >= 400) throw new Error(`${procedure} ${res.status}: ${parsed.json?.message ?? ""}`);
    return parsed.json as T;
  };
  const hubSpace = async (bearer: string) => {
    const res = await handles.app.request("/internal/hub-space", { headers: { authorization: `Bearer ${bearer}` } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { space: string | null }).space;
  };
  /** What the app's home and a chat read, with the calls the app makes (agent RemoteStickData). */
  const seenBy = async (bearer: string, stickId: string) => {
    const { spaces } = await rpc<{ spaces: Array<{ id: string }> }>(bearer, "spaces/list");
    const ids = spaces.map((s) => s.id).sort();
    const sticks: Record<string, string[]> = {};
    for (const id of ids) sticks[id] = (await rpc<Array<{ id: string }>>(bearer, "bots/list", undefined, id)).map((b) => b.id).sort();
    const page = await rpc<{ messages: Array<{ id: string }> }>(bearer, "threads/messages", { botId: stickId });
    return { hub: await hubSpace(bearer), sticks, messages: page.messages.map((m) => m.id) };
  };
  const internal = async (path: string) => {
    const res = await handles.app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
  };
  const rename = async (from: string, to: string, site: string) => {
    await internal("/internal/drain");
    const file = join(dataDir, `rename-${to}-${(nonce += 1)}.json`);
    const report = await renameTenant(one, { from, to, site }, { writeBackup: (json) => writeFileSync(file, json, { mode: 0o600, flag: "wx" }) });
    expect(report.renamed).toBe(true);
    await internal("/internal/resume");
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-owner-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-owner-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    // One connection, as sticks-org gets, so the rename's BEGIN and COMMIT hold together.
    const pool = createPool(pg.getConnectionUri(), { poolMax: 1 });
    const client = await pool.connect();
    one = async (text, values = []) => (await client.query(text, values)).rows as unknown[];
    closeOne = async () => {
      client.release();
      await pool.end();
    };
  }, 600_000);

  afterAll(async () => {
    await closeOne?.();
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("keeps their Sticks, chats and team space, there and back, and is nobody else's", async () => {
    // Today: the hub's owner, with the lead Stick, the hub team's space and a chat.
    await registerTenant(handles.sql, { tenant: "hub", site: PLATFORM, company: "Sticks Platforms", publicKey: publicRaw });
    await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: publicRaw });
    const today = await signIn("hub", PLATFORM, BEFORE);
    expect(today.userId).toBe(OWNER);
    const lead = await prisma.bot.findFirstOrThrow({ where: { spawnKey: LEAD_SPAWN_KEY } });
    const thread =
      (await prisma.thread.findFirst({ where: { botId: lead.id, userId: OWNER } })) ??
      (await prisma.thread.create({ data: { spaceId: lead.spaceId, botId: lead.id, userId: OWNER } }));
    const said = await prisma.message.create({ data: { threadId: thread.id, seq: 1, role: "user", blocks: [{ kind: "text", text: "What did we sell?" }] } });
    const before = await seenBy(today.bearer, lead.id);
    const chief = await prisma.bot.findFirstOrThrow({ where: { spawnKey: SENIOR_CHIEF_SPAWN_KEY } });
    expect(before.hub).toBe(chief.spaceId);
    expect(before.sticks[lead.spaceId]).toContain(lead.id);
    expect(before.sticks[chief.spaceId]).toContain(chief.id);
    expect(before.messages).toContain(said.id);

    const nav = await rpc<{ current: { id: string }; spaces: Array<{ id: string }> }>(today.bearer, "spaces/list");
    expect(nav.current.id).toBe(lead.spaceId);
    expect(nav.spaces.map((s) => s.id).sort()).toEqual([lead.spaceId, chief.spaceId].sort());
    await expect(rpc(today.bearer, "spaces/list", null)).rejects.toThrow(/400/);

    // The switch. By email they would be a new person, without the hub team's space.
    await rename("hub", "sticks-platforms", HOME);
    const byEmail = await signIn("sticks-platforms", HOME, { user: EMAIL, role: "Sticks Admin", platform_site: PLATFORM });
    expect(byEmail.userId).toBe(`hub/${EMAIL}`);
    expect(await hubSpace(byEmail.bearer)).toBeNull();
    // Named as Pulsar names them, they are the same person and see the same as before.
    const after = await signIn("sticks-platforms", HOME, AFTER);
    expect(after.userId).toBe(OWNER);
    expect(await seenBy(after.bearer, lead.id)).toEqual(before);
    expect(await prisma.bot.count({ where: { spawnKey: { in: [LEAD_SPAWN_KEY, SENIOR_CHIEF_SPAWN_KEY] } } })).toBe(2);
    // Their own Pulsar calls go to the platform address with Sticks Platforms named.
    expect(await platformCallerOf(handles.sql, after.raw)).toEqual({ platformSite: PLATFORM, business: "sticks-platforms" });
    // A session from before the switch still works, as the same person.
    expect(await seenBy(today.bearer, lead.id)).toEqual(before);

    // In another business they are their own email there, and never this person; nor is that business's Administrator.
    const acme = await signIn("acme", "acme.usesticks.com", { user: EMAIL, role: "Sticks Admin", platform_site: PLATFORM });
    expect(acme.userId).toBe(`acme/${EMAIL}`);
    const acmeAdmin = await signIn("acme", "acme.usesticks.com", BEFORE);
    expect(acmeAdmin.userId).toBe("acme/Administrator");
    for (const other of [acme, acmeAdmin]) {
      expect(await hubSpace(other.bearer)).toBeNull();
      const { spaces } = await rpc<{ spaces: Array<{ id: string }> }>(other.bearer, "spaces/list");
      expect(spaces.map((s) => s.id)).not.toContain(lead.spaceId);
    }

    // Going back: today's sign-in finds the same person again, whose calls go to the hub's own address as before.
    await rename("sticks-platforms", "hub", PLATFORM);
    const back = await signIn("hub", PLATFORM, BEFORE);
    expect(back.userId).toBe(OWNER);
    expect(await seenBy(back.bearer, lead.id)).toEqual(before);
    expect(await platformCallerOf(handles.sql, back.raw)).toBeUndefined();
  }, 120_000);

  it("is the only one in the hub team's space, also when another owner was let in before (agent queue item 385)", async () => {
    const chief = await prisma.bot.findFirstOrThrow({ where: { spawnKey: SENIOR_CHIEF_SPAWN_KEY } });
    const lead = await prisma.bot.findFirstOrThrow({ where: { spawnKey: LEAD_SPAWN_KEY } });
    const second = await signIn("hub", PLATFORM, { user: "second@example.com", role: "Sticks Owner" });
    const secondSees = async () => {
      const { spaces } = await rpc<{ spaces: Array<{ id: string }> }>(second.bearer, "spaces/list");
      return { hub: await hubSpace(second.bearer), spaces: spaces.map((s) => s.id) };
    };
    // An owner of the platform's business, but not in the hub's team, by its id either.
    expect(await secondSees()).toEqual({ hub: null, spaces: [lead.spaceId] });
    await expect(rpc(second.bearer, "bots/list", undefined, chief.spaceId)).rejects.toThrow();

    // As an owner was let in before this was mended.
    const { organizationId } = await prisma.space.findUniqueOrThrow({ where: { id: chief.spaceId } });
    await prisma.spaceMember.create({ data: { id: "second-in-hub", spaceId: chief.spaceId, organizationId, userId: second.userId, role: "owner", createdAt: new Date() } });
    expect((await secondSees()).hub).toBe(chief.spaceId);
    // Their own sign-in changes nothing there; the platform owner's puts them out, and nobody else.
    await signIn("hub", PLATFORM, { user: "second@example.com", role: "Sticks Owner" });
    const ray = await signIn("hub", PLATFORM, BEFORE);
    expect(await secondSees()).toEqual({ hub: null, spaces: [lead.spaceId] });
    await expect(rpc(second.bearer, "bots/list", undefined, chief.spaceId)).rejects.toThrow();
    expect(await hubSpace(ray.bearer)).toBe(chief.spaceId);
    expect(await prisma.spaceMember.findMany({ where: { spaceId: chief.spaceId }, select: { userId: true } })).toEqual([{ userId: OWNER }]);
  }, 120_000);
});
