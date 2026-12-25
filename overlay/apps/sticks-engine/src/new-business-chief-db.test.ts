import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { isChiefOfStaff } from "./company-vat.js";
import { DutyStore } from "./duty.js";
import { CHIEF_OF_STAFF_SPAWN_KEY, startOnboardingSession, VAT_REGISTRATION_ASK, WORKING_HOURS_ASK } from "./onboarding-sessions.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import type { NodeEnv } from "./serve.js";
import { registerTenant } from "./tenants.js";

// Ray 2026-12-25 ("Yes, set them up"), on a real Postgres: a business that was made without the onboarding chat gets its
// chief of staff at the platform owner's sign-in there, once, and nobody else's sign-in makes one.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0990";
const AUTH_SECRET = "auth-secret-for-tests-" + "0990-0990-0990";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const RAY = "ray@usesticks.com";
const PLATFORM = "platform.usesticks.com";

describe("the chief of staff of a business made without the onboarding chat", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let nonce = 0;

  /** Signs in and returns the session's bearer value. */
  const signIn = async (tenant: string, user: string, role: string, platformSite?: string, query: SqlQuery = handles.sql) => {
    const now = Math.floor(Date.now() / 1000);
    const body = { tenant, user, role, exp: now + 300, ...(platformSite ? { platform_site: platformSite } : {}) };
    const envelope = signEnvelope(body, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: `${tenant}.usesticks.com` }, nowSeconds: now, nonce: `n${(nonce += 1)}`,
    });
    const front = pulsarFront(handles.app, {
      query, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: { HUB_ADMIN_EMAIL: RAY },
    });
    const authorization = `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    const res = await front.fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization } }), {} as NodeEnv);
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  };

  const sticks = async (tenant: string) =>
    (await handles.sql(
      `SELECT b.* FROM bots b JOIN spaces s ON s.id = b."spaceId" JOIN sticks_tenants t ON t.org_id = s."organizationId" WHERE t.tenant = $1`,
      [tenant],
    )) as Array<{ id: string; name: string; description: string; instructions: string; userId: string; spaceId: string; spawnKey: string; computerId: string | null }>;

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-new-chief-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-new-chief-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    for (const tenant of ["acme", "globex", "initech"]) {
      await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: publicRaw });
    }
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("makes one chief of staff for the platform owner, ready to work, and never a second", async () => {
    await Promise.all([signIn("acme", RAY, "Sticks Admin", PLATFORM), signIn("acme", RAY, "Sticks Admin", PLATFORM)]);
    const [chief, ...more] = await sticks("acme");
    expect(more).toEqual([]);
    expect(chief!.description).toMatch(/^Chief of staff\n.*\((He\/him|She\/her)\)$/);
    expect(chief!.name).toMatch(/^\p{L}+$/u);
    expect(chief!.userId).toBe(`acme/${RAY}`);
    expect(chief!.spawnKey).toBe(`${CHIEF_OF_STAFF_SPAWN_KEY}:${chief!.id}`);
    expect(await isChiefOfStaff(handles.sql, chief!.id)).toBe(true);
    // The hours question and the VAT rule of every chief, and no word of a chat that never was.
    expect(chief!.instructions).toContain(WORKING_HOURS_ASK);
    expect(chief!.instructions).toContain(VAT_REGISTRATION_ASK);
    expect(chief!.instructions).not.toContain("onboarding-summary.md");
    // It has a chat and a computer, or the app could not list the team.
    expect(chief!.computerId).toBeTruthy();
    expect(await handles.sql(`SELECT 1 FROM threads WHERE "botId" = $1`, [chief!.id])).toHaveLength(1);
    const org = (await handles.sql(`SELECT org_id FROM sticks_tenants WHERE tenant = 'acme'`)) as Array<{ org_id: string }>;
    expect(await new DutyStore(handles.sql).companyHours(org[0]!.org_id)).toBeTruthy();

    // Archived is the owner's own choice: it is not made again.
    await handles.sql(`UPDATE bots SET "archivedAt" = now() WHERE id = $1`, [chief!.id]);
    await signIn("acme", RAY, "Sticks Admin", PLATFORM);
    expect(await sticks("acme")).toHaveLength(1);
  });

  it("makes none for anybody else, nor beside the onboarding chat", async () => {
    await signIn("globex", "owner@globex.co", "Sticks Owner");
    await signIn("globex", "helper@usesticks.com", "Sticks Admin", PLATFORM); // another platform administrator
    await signIn("globex", RAY, "Sticks Admin"); // his email, but signed in at the business itself
    expect(await sticks("globex")).toEqual([]);

    const chat = { tenant: "initech", site: "initech.usesticks.com", company: "initech" };
    const started = await startOnboardingSession(handles.sql, "onboarding-token-initech", AUTH_SECRET, new Date(), chat);
    await signIn("initech", RAY, "Sticks Admin", PLATFORM);
    expect((await sticks("initech")).map((b) => b.id)).toEqual([started.stickId]);
  });

  it("signs him in even when the chief can't be made", async () => {
    const down = async (sql: string, values: unknown[] = []) => {
      if (sql.includes("INSERT INTO bots")) throw new Error("no room");
      return handles.sql(sql, values);
    };
    await signIn("globex", RAY, "Sticks Admin", PLATFORM, down as SqlQuery);
    expect(await sticks("globex")).toEqual([]);
    await signIn("globex", RAY, "Sticks Admin", PLATFORM); // the next sign-in makes it
    expect(await sticks("globex")).toHaveLength(1);
  });
});
