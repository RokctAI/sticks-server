import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { isChiefOfStaff } from "./company-vat.js";
import { COMPANY_TEMPLATES_PATH } from "./company-templates.js";
import { DutyStore } from "./duty.js";
import { CHIEF_OF_STAFF_SPAWN_KEY, startOnboardingSession, VAT_REGISTRATION_ASK, WORKING_HOURS_ASK } from "./onboarding-sessions.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { PRESET_TEAMS } from "./preset-team-list.js";
import { presetMemberId } from "./preset-teams.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { ensureStickSetup, teamComputerKeys } from "./stick-setup.js";
import type { NodeEnv } from "./serve.js";
import { registerTenant } from "./tenants.js";

// Ray 2026-12-25 ("Yes, set them up"), on a real Postgres: a business that was made without the onboarding chat gets its
// chief of staff at the platform owner's sign-in there or at its own owner's, once, and nobody else's sign-in makes one.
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
    for (const tenant of ["acme", "globex", "initech", "umbrella", "cortex", "supacharge", "polaris"]) {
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

  it("sets a Stick up for two sign-ins at the same moment, and neither fails", async () => {
    const [chief] = await sticks("acme");
    const stick = { id: chief!.id, spaceId: chief!.spaceId, userId: chief!.userId };
    const { scopeKey } = teamComputerKeys(stick.spaceId, stick.userId);
    // Postgres failed about one in eight of these, and that sign-in left the chief without its hours.
    for (let round = 0; round < 80; round += 1) {
      await handles.sql(`UPDATE bots SET "computerId" = NULL WHERE id = $1`, [stick.id]);
      await handles.sql(`DELETE FROM computers WHERE "scopeKey" = $1`, [scopeKey]);
      await Promise.all([ensureStickSetup(handles.sql, stick), ensureStickSetup(handles.sql, stick)]);
    }
    expect((await sticks("acme"))[0]!.computerId).toBeTruthy();
    expect(await handles.sql(`SELECT 1 FROM computers WHERE "scopeKey" = $1`, [scopeKey])).toHaveLength(1);
  }, 60_000);

  it("makes one for a customer at their own first sign-in, and it is theirs (Ray 2027-01-01, agent queue item 1268)", async () => {
    await Promise.all([signIn("umbrella", "owner@umbrella.co", "Sticks Owner"), signIn("umbrella", "owner@umbrella.co", "Sticks Owner")]);
    const [chief, ...more] = await sticks("umbrella");
    expect(more).toEqual([]);
    expect(chief!.description).toMatch(/^Chief of staff\n/);
    expect(chief!.userId).toBe("umbrella/owner@umbrella.co");
    expect(chief!.computerId).toBeTruthy();
    await signIn("umbrella", "second@umbrella.co", "Sticks Owner"); // another owner works with the same one
    expect((await sticks("umbrella")).map((b) => b.id)).toEqual([chief!.id]);
  });

  it("makes none for anybody else, nor beside the onboarding chat", async () => {
    await signIn("globex", "admin@globex.co", "Sticks Admin");
    await signIn("globex", "helper@usesticks.com", "Sticks Admin", PLATFORM); // another platform administrator
    await signIn("globex", RAY, "Sticks Admin"); // his email, but signed in at the business itself
    expect(await sticks("globex")).toEqual([]);

    const chat = { tenant: "initech", site: "initech.usesticks.com", company: "initech" };
    const started = await startOnboardingSession(handles.sql, "onboarding-token-initech", AUTH_SECRET, new Date(), chat);
    await signIn("initech", RAY, "Sticks Admin", PLATFORM);
    await signIn("initech", "owner@initech.co", "Sticks Owner");
    expect((await sticks("initech")).map((b) => b.id)).toEqual([started.stickId]);
  });

  it("gives Cortex Agency the team planned for it, once, with hours of its own (Ray 2026-12-25)", async () => {
    await Promise.all([signIn("cortex", RAY, "Sticks Admin", PLATFORM), signIn("cortex", RAY, "Sticks Admin", PLATFORM)]);
    await signIn("cortex", RAY, "Sticks Admin", PLATFORM);
    const team = (await sticks("cortex")) as Array<Awaited<ReturnType<typeof sticks>>[number] & { parentBotId: string | null }>;
    const role = (r: string) => team.find((b) => b.description.startsWith(`${r}\n`))!;
    expect(team.map((b) => b.description.split("\n")[0]).sort()).toEqual(["Chief of staff", "Designer", "Dev lead", "Developer", "Marketer", "Portfolio and content", "Reliability engineer"]);
    const chief = role("Chief of staff");
    expect(await isChiefOfStaff(handles.sql, chief.id)).toBe(true);
    expect(chief.instructions).toContain("Cortex Agency");
    expect(chief.instructions).not.toContain(WORKING_HOURS_ASK);
    expect(role("Developer").parentBotId).toBe(role("Dev lead").id);
    for (const r of ["Dev lead", "Designer", "Marketer", "Reliability engineer", "Portfolio and content"]) expect(role(r).parentBotId).toBe(chief.id);
    expect(new Set(team.map((b) => b.name)).size).toBe(7);
    const duty = new DutyStore(handles.sql);
    for (const b of team) {
      expect(b.userId).toBe(`cortex/${RAY}`);
      expect(b.computerId).toBeTruthy();
      expect(await handles.sql(`SELECT 1 FROM threads WHERE "botId" = $1`, [b.id])).toHaveLength(1);
      if (b.id !== chief.id) expect((await duty.get(b.id)).source).toBe("always");
    }
    const org = (await handles.sql(`SELECT org_id FROM sticks_tenants WHERE tenant = 'cortex'`)) as Array<{ org_id: string }>;
    expect(await duty.companyHours(org[0]!.org_id)).toBeNull();

    // What the owner takes off stays off, deleted or archived.
    await handles.sql(`UPDATE bots SET "archivedAt" = now() WHERE id = $1`, [role("Portfolio and content").id]);
    await handles.sql(`DELETE FROM bots WHERE id = $1`, [role("Developer").id]);
    await signIn("cortex", RAY, "Sticks Admin", PLATFORM);
    expect(await sticks("cortex")).toHaveLength(6);
    // A member the plan gets later joins the team that stands.
    await handles.sql(`DELETE FROM sticks_preset_made WHERE key = 'developer'`);
    await signIn("cortex", RAY, "Sticks Admin", PLATFORM);
    expect((await sticks("cortex")).map((b) => b.id)).toContain(presetMemberId(chief.spaceId, "developer"));
  });

  it("a chief of staff that was told to offer GitHub at once stops at the next sign-in, and what the owner wrote stays (Ray 2026-12-28)", async () => {
    const chief = (await sticks("cortex")).find((b) => b.description.startsWith("Chief of staff\n"))!;
    const now = "Say nothing of GitHub until a project's code is needed";
    expect(chief.instructions).toContain(now);
    await handles.sql(`UPDATE bots SET instructions = $2 WHERE id = $1`, [chief.id, "Mine first. In your first chat ask which client project comes first and offer to connect GitHub. Mine last."]);
    await signIn("cortex", RAY, "Sticks Admin", PLATFORM);
    const said = (await sticks("cortex")).find((b) => b.id === chief.id)!.instructions;
    expect(said).toMatch(/^Mine first\. .*comes first\. Say nothing of GitHub until .* Mine last\.$/);
    expect(said).not.toContain("offer to connect GitHub");
  });

  it("gives Supacharge and Polaris the teams he said yes to, on the business's own hours", async () => {
    for (const [tenant, roles] of [
      ["supacharge", ["Bookkeeper", "Brand and marketing", "Chief of staff", "Lesson keeper", "Parent and student support"]],
      ["polaris", ["Chief of staff", "Compliance officer"]],
    ] as const) {
      await signIn(tenant, RAY, "Sticks Admin", PLATFORM);
      const team = await sticks(tenant);
      expect(team.map((b) => b.description.split("\n")[0]).sort()).toEqual(roles);
      expect(team.find((b) => b.description.startsWith("Chief of staff"))!.instructions).toContain(WORKING_HOURS_ASK);
      // Cortex does the marketing, and the chief is the one who briefs it.
      expect(team.find((b) => b.description.startsWith("Chief of staff"))!.instructions).toContain("Cortex Agency");
      const duty = new DutyStore(handles.sql);
      for (const b of team.filter((x) => !x.description.startsWith("Chief of staff"))) expect((await duty.get(b.id)).source).toBe("company");
    }
  });

  it("every planned team is whole: known managers, one key each, and no word that Sticks don't use", () => {
    for (const { chief, members } of Object.values(PRESET_TEAMS)) {
      const keys = members.map((m) => m.key);
      expect(new Set(keys).size).toBe(keys.length);
      members.forEach((m, i) => m.reportsTo && expect(keys.slice(0, i)).toContain(m.reportsTo));
      for (const text of [chief, ...members.flatMap((m) => [m.role, m.purpose, m.instructions])]) {
        expect(text.replaceAll("never a bot", "")).not.toMatch(/\bbots?\b|rokct|rakazo/i);
      }
    }
  });

  it("gives a chief that was left without its chat or computer both at the next sign-in", async () => {
    const chief = (await sticks("polaris")).find((b) => b.description.startsWith("Chief of staff"))!;
    await handles.sql(`DELETE FROM threads WHERE "botId" = $1`, [chief.id]);
    await handles.sql(`UPDATE bots SET "computerId" = NULL WHERE id = $1`, [chief.id]);
    await signIn("polaris", RAY, "Sticks Admin", PLATFORM);
    expect((await sticks("polaris")).find((b) => b.id === chief.id)!.computerId).not.toBeNull();
    expect(await handles.sql(`SELECT 1 FROM threads WHERE "botId" = $1`, [chief.id])).toHaveLength(1);
    expect(await sticks("polaris")).toHaveLength(2);
  });

  it("gives a chief whose making stopped halfway its hours and templates at the next sign-in, and leaves the owner's hours alone", async () => {
    const chief = (await sticks("polaris")).find((b) => b.description.startsWith("Chief of staff"))!;
    const [{ org_id: org }] = (await handles.sql(`SELECT org_id FROM sticks_tenants WHERE tenant = 'polaris'`)) as [{ org_id: string }];
    const duty = new DutyStore(handles.sql);
    const templates = () => handles.sql(`SELECT 1 FROM memory_documents WHERE "botId" = $1 AND path = $2`, [chief.id, COMPANY_TEMPLATES_PATH]);
    const undo = async () => {
      await duty.setCompanyHours(org, null);
      await handles.sql(`DELETE FROM memory_documents WHERE "botId" = $1 AND path = $2`, [chief.id, COMPANY_TEMPLATES_PATH]);
    };
    await undo();
    // The hours fail once: he is signed in, and nothing says that the chief is finished.
    const down = async (sql: string, values: unknown[] = []) => {
      if (sql.includes("INSERT INTO sticks_company_hours")) throw new Error("no room");
      return handles.sql(sql, values);
    };
    await signIn("polaris", RAY, "Sticks Admin", PLATFORM, down as SqlQuery);
    expect(await templates()).toHaveLength(0);
    await signIn("polaris", RAY, "Sticks Admin", PLATFORM);
    expect((await duty.companyHours(org))?.source).toBe("default");
    expect(await templates()).toHaveLength(1);
    // Finished: hours the owner takes away stay away.
    await duty.setCompanyHours(org, null);
    await signIn("polaris", RAY, "Sticks Admin", PLATFORM);
    expect(await duty.companyHours(org)).toBeNull();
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
