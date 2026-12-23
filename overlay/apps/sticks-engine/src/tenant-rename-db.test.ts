import { generateKeyPairSync, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { createPool } from "../../../packages/db/src/database/client.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { deleteEngineAccount, AccountDeleteRefused } from "./account-delete.js";
import { isHubOrg } from "./credits-wrap-up.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { mayUseOnboardingToken } from "./hub-onboarding.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import type { NodeEnv } from "./serve.js";
import { renameTenant } from "./tenant-rename.js";
import { ensureTenantsTable, knownTenant, newOrg, registerTenant, TENANTS_COLUMNS_SQL, TenantError } from "./tenants.js";

// Queue item 115 (the one-site switch-over plan, step 5): on a real Postgres, today's hub tenant ("hub" at
// platform.usesticks.com, with its lead Stick, a chat and a memory) is renamed to Sticks Platforms
// ("sticks-platforms" at sp.usesticks.com). The owner signs in at the new address as the same person, sees the same
// Sticks and chat, and the platform's rules (no credit limit, the onboarding token, the kept Administrator) follow
// the tenant. The old name can't come back as a second, empty space; renaming back is the way back.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0115";
const AUTH_SECRET = "auth-secret-for-tests-" + "0115-0115-0115";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const OTHER_KEY = "B".repeat(43) + "=";
const env = {} as NodeEnv;

describe("renaming the hub tenant to Sticks Platforms on a real database (queue item 115)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let one: (text: string, values?: unknown[]) => Promise<unknown[]>;
  let closeOne: () => Promise<void>;
  let nonce = 0;

  const token = (tenant: string, site: string) => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant, user: "Administrator", role: "Sticks Owner", exp: now + 300 }, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: site }, nowSeconds: now, nonce: `n${(nonce += 1)}`,
    });
    return `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
  };
  const front = () =>
    pulsarFront(handles.app, {
      query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: {},
      engineSecret: () => ENGINE_SECRET,
    });
  const signIn = (tenant: string, site: string) =>
    front().fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization: token(tenant, site) } }), env);
  const internal = (path: string, body: unknown = {}) =>
    handles.app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const sessionUsers = async () =>
    ((await handles.sql(`SELECT DISTINCT "userId" FROM session ORDER BY "userId"`)) as Array<{ userId: string }>).map((r) => r.userId);

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-rename-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-rename-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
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

  it("moves no Stick, chat, memory or person, and the platform's rules follow it", async () => {
    // Today's live table: the hub registered before the two new columns existed.
    await handles.sql(`ALTER TABLE sticks_tenants DROP COLUMN IF EXISTS platform, DROP COLUMN IF EXISTS user_prefix`);
    const hubOrg = await newOrg(handles.sql, "Sticks Platforms", new Date());
    await handles.sql(`INSERT INTO sticks_tenants (tenant, site, org_id, space_id, public_key) VALUES ('hub', 'platform.usesticks.com', $1, $2, $3)`, [
      hubOrg.orgId,
      hubOrg.spaceId,
      publicRaw,
    ]);
    // The upgraded engine adds them on its next start: the hub becomes the platform's own, its users keep "hub/".
    const fresh = (text: string, values?: unknown[]) => handles.sql(text, values);
    await ensureTenantsTable(fresh);
    for (const statement of TENANTS_COLUMNS_SQL) await handles.sql(statement); // running them again changes nothing
    const seeded = (await handles.sql(`SELECT user_prefix, platform FROM sticks_tenants WHERE tenant = 'hub'`)) as Array<{ user_prefix: string; platform: boolean }>;
    expect(seeded[0]).toEqual({ user_prefix: "hub", platform: true });
    expect((await internal("/internal/resume")).status).toBe(200); // reloads the tenant list
    expect(knownTenant("platform.usesticks.com")?.platform).toBe(true);
    await setTenantPulsar(handles.sql, "hub", "http://hub-app:8001");
    const acme = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: OTHER_KEY });
    expect(acme.platform).toBe(false);

    // The owner signs in at today's address: the lead Stick is made, and they chat with it.
    expect((await signIn("hub", "platform.usesticks.com")).status).toBe(200);
    expect(await sessionUsers()).toEqual(["hub/Administrator"]);
    const lead = await prisma.bot.findFirstOrThrow({ where: { spawnKey: LEAD_SPAWN_KEY } });
    expect(lead.spaceId).toBe(hubOrg.spaceId);
    const thread =
      (await prisma.thread.findFirst({ where: { botId: lead.id } })) ??
      (await prisma.thread.create({ data: { spaceId: hubOrg.spaceId, botId: lead.id, userId: "hub/Administrator" } }));
    await prisma.message.create({ data: { threadId: thread.id, seq: 1, role: "user", blocks: [{ kind: "text", text: "What did we sell?" }] } });
    await prisma.memoryDocument.create({
      data: { spaceId: hubOrg.spaceId, userId: "hub/Administrator", botId: lead.id, scope: "bot", path: "notes.md", content: "Likes short answers" },
    });
    const before = {
      bots: await prisma.bot.count({ where: { space: { organizationId: hubOrg.orgId } } }),
      threads: await prisma.thread.count({ where: { space: { organizationId: hubOrg.orgId } } }),
      messages: await prisma.message.count({ where: { threadId: thread.id } }),
      memories: await prisma.memoryDocument.count({ where: { botId: lead.id } }),
    };
    expect(await isHubOrg(handles.sql, hubOrg.orgId, {})).toBe(true);

    // A check changes nothing and needs no drain; the real rename refuses until the engine is drained.
    const checked = await renameTenant(one, { from: "hub", to: "sticks-platforms", site: "sp.usesticks.com" }, { check: true });
    expect(checked.renamed).toBe(false);
    expect(checked.rows_before["bots.spaceId"]).toBe(before.bots);
    expect(checked.changes).toMatchObject({ sticks_tenants: 1, sticks_tenant_pulsar: 1 });
    const backupFile = join(dataDir, "rename-backup.json");
    const backup = { writeBackup: (json: string) => void writeFileSyncFor(backupFile, json) };
    await expect(renameTenant(one, { from: "hub", to: "sticks-platforms", site: "sp.usesticks.com" }, backup)).rejects.toThrow(/drain the engine/);
    // Another tenant's name or address is refused, and so is a platform name for a tenant that isn't the platform's.
    expect((await internal("/internal/drain")).status).toBe(200);
    await expect(renameTenant(one, { from: "hub", to: "acme", site: "sp.usesticks.com" }, backup)).rejects.toThrow(/another tenant/);
    await expect(renameTenant(one, { from: "acme", to: "sticks-platforms", site: "x.usesticks.com" }, backup)).rejects.toThrow(/platform's own/);
    expect(((await handles.sql(`SELECT tenant FROM sticks_tenants ORDER BY tenant`)) as Array<{ tenant: string }>).map((r) => r.tenant)).toEqual(["acme", "hub"]);

    // The rename itself, drained.
    const report = await renameTenant(one, { from: "hub", to: "sticks-platforms", site: "sp.usesticks.com" }, backup);
    expect(report.renamed).toBe(true);
    expect(report.rows_after).toEqual(report.rows_before);
    const saved = JSON.parse(await readFile(backupFile, "utf8")) as { plan: { backup: Record<string, Array<Record<string, unknown>>> } };
    expect(saved.plan.backup.sticks_tenants![0]).toMatchObject({ tenant: "hub", site: "platform.usesticks.com", org_id: hubOrg.orgId });
    expect((await internal("/internal/resume")).status).toBe(200);

    // Same organization, same space, same Sticks, chat and person; the platform's rules follow the new name.
    const row = (await handles.sql(`SELECT * FROM sticks_tenants WHERE tenant = 'sticks-platforms'`)) as Array<Record<string, unknown>>;
    expect(row[0]).toMatchObject({ site: "sp.usesticks.com", org_id: hubOrg.orgId, space_id: hubOrg.spaceId, user_prefix: "hub", platform: true, public_key: publicRaw });
    expect((await handles.sql(`SELECT url FROM sticks_tenant_pulsar WHERE tenant = 'sticks-platforms'`)) as unknown[]).toHaveLength(1);
    expect((await signIn("sticks-platforms", "sp.usesticks.com")).status).toBe(200);
    expect(await sessionUsers()).toEqual(["hub/Administrator"]);
    expect(await prisma.bot.count({ where: { spawnKey: LEAD_SPAWN_KEY } })).toBe(1);
    expect(await prisma.bot.count({ where: { space: { organizationId: hubOrg.orgId } } })).toBe(before.bots);
    expect(await prisma.thread.count({ where: { space: { organizationId: hubOrg.orgId } } })).toBe(before.threads);
    expect(await prisma.message.count({ where: { threadId: thread.id } })).toBe(before.messages);
    expect(await prisma.memoryDocument.count({ where: { botId: lead.id } })).toBe(before.memories);
    expect((await prisma.thread.findUniqueOrThrow({ where: { id: thread.id } })).userId).toBe("hub/Administrator");
    expect(await isHubOrg(handles.sql, hubOrg.orgId, {})).toBe(true);
    expect(await isHubOrg(handles.sql, acme.orgId, {})).toBe(false);
    expect(await mayUseOnboardingToken(handles.sql, hubOrg.orgId)).toBe(true);
    await expect(deleteEngineAccount(handles.sql, knownTenant("sp.usesticks.com")!, "Administrator")).rejects.toBeInstanceOf(AccountDeleteRefused);

    // The old address signs no one in, and neither old nor new name can be registered as a second, empty space.
    expect((await signIn("hub", "platform.usesticks.com")).status).toBe(401);
    await expect(registerTenant(handles.sql, { tenant: "hub", site: "platform.usesticks.com", company: "Hub", publicKey: publicRaw })).rejects.toThrow(TenantError);
    await expect(registerTenant(handles.sql, { tenant: "hub", site: "new.usesticks.com", company: "Hub", publicKey: OTHER_KEY })).rejects.toThrow(/renamed/);
    await expect(registerTenant(handles.sql, { tenant: "fresh", site: "platform.usesticks.com", company: "F", publicKey: OTHER_KEY })).rejects.toThrow(/renamed/);
    // Pulsar's own registration of Sticks Platforms on the one site finds the renamed tenant: nothing new is made.
    const again = await registerTenant(handles.sql, { tenant: "sticks-platforms", site: "sp.usesticks.com", company: "Sticks Platforms", publicKey: publicRaw });
    expect(again.orgId).toBe(hubOrg.orgId);
    expect(await prisma.organization.count({ where: { id: { in: [hubOrg.orgId, acme.orgId] } } })).toBe(2);
    expect(((await handles.sql(`SELECT tenant FROM sticks_tenants ORDER BY tenant`)) as Array<{ tenant: string }>).map((r) => r.tenant)).toEqual(["acme", "sticks-platforms"]);
    // The other business was never touched.
    expect(knownTenant("acme.usesticks.com")).toMatchObject({ tenant: "acme", orgId: acme.orgId, platform: false });

    // The way back: the same command with the names swapped.
    expect((await internal("/internal/drain")).status).toBe(200);
    const back = await renameTenant(one, { from: "sticks-platforms", to: "hub", site: "platform.usesticks.com" }, {
      writeBackup: (json) => void writeFileSyncFor(join(dataDir, "rename-back.json"), json),
    });
    expect(back.renamed).toBe(true);
    expect((await internal("/internal/resume")).status).toBe(200);
    expect((await signIn("hub", "platform.usesticks.com")).status).toBe(200);
    expect(await sessionUsers()).toEqual(["hub/Administrator"]);
    expect((await signIn("sticks-platforms", "sp.usesticks.com")).status).toBe(401);
    expect(await prisma.bot.count({ where: { spawnKey: LEAD_SPAWN_KEY } })).toBe(1);
    expect(await prisma.thread.count({ where: { space: { organizationId: hubOrg.orgId } } })).toBe(before.threads);
    expect(await isHubOrg(handles.sql, hubOrg.orgId, {})).toBe(true);
    const left = (await handles.sql(`SELECT tenant, renamed_to FROM sticks_tenants_renamed`)) as Array<{ tenant: string; renamed_to: string }>;
    expect(left).toEqual([{ tenant: "sticks-platforms", renamed_to: "hub" }]);
  });
});

// As the CLI writes it: a new file only, readable by the engine's user alone.
function writeFileSyncFor(file: string, json: string): void {
  writeFileSync(file, json, { mode: 0o600, flag: "wx" });
}
