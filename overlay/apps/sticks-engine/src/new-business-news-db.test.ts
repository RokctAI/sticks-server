import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { missingNote, newBusinessNewsPass, readyNote } from "./new-business-news.js";
import { startOnboardingSession } from "./onboarding-sessions.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import type { NodeEnv } from "./serve.js";
import { registerTenant } from "./tenants.js";

// Ray 2026-12-26 ("Yes, and add the news"), on a real Postgres: his senior chief of staff tells him once that a new
// business of his and its whole team are ready, or after a day what is missing, and nothing about anybody else's.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1055";
const AUTH_SECRET = "auth-secret-for-tests-" + "1055-1055-1055";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const RAY = "ray@usesticks.com";
const PLATFORM = "platform.usesticks.com";
const HOUR = 60 * 60_000;

describe("the news of a new business", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let nonce = 0;
  const start = Date.now();
  const notes: Array<{ stick: string; text: string }> = [];

  const register = (tenant: string) => registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: publicRaw });
  const signIn = async (tenant: string, user: string, role: string, platformSite?: string) => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant, user, role, exp: now + 300, ...(platformSite ? { platform_site: platformSite } : {}) }, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: `${tenant}.usesticks.com` }, nowSeconds: now, nonce: `n${(nonce += 1)}`,
    });
    const front = pulsarFront(handles.app, {
      query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "",
      env: { HUB_ADMIN_EMAIL: RAY, STICKS_HUB_TEAM_SPACE: "1" },
    });
    const authorization = `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    const res = await front.fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization } }), {} as NodeEnv);
    expect(res.status).toBe(200);
  };
  /** One look this many hours after the start; answers the messages it wrote. */
  const look = async (hours = 0, postNote = async (stick: { id: string }, text: string) => void notes.push({ stick: stick.id, text })) => {
    notes.length = 0;
    await newBusinessNewsPass({
      query: handles.sql, postNote, businessName: async (org) => {
        const [t] = (await handles.sql(`SELECT tenant FROM sticks_tenants WHERE org_id = $1`, [org])) as Array<{ tenant: string }>;
        return `The ${t!.tenant} company`;
      },
      env: { HUB_ADMIN_EMAIL: RAY }, now: () => new Date(start + hours * HOUR),
    });
    return notes.map((n) => n.text);
  };
  const sticks = async (tenant: string) =>
    (await handles.sql(`SELECT b.id, b.name, b.description, b."computerId" FROM bots b JOIN sticks_tenants t ON t.space_id = b."spaceId" WHERE t.tenant = $1`, [tenant])) as Array<{
      id: string; name: string; description: string; computerId: string | null;
    }>;

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-business-news-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-business-news-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    for (const tenant of ["hub", "acme"]) await register(tenant);
    await signIn("hub", "Administrator", "Sticks Owner");
    // As the hub's own Administrator has it live (pulsar-session.ts userIdentity reads the process's own settings).
    await handles.sql(`UPDATE "user" SET email = $1 WHERE id = 'hub/Administrator'`, [RAY]);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("says nothing of a business that was there before", async () => {
    expect(await look()).toEqual([]);
    await signIn("acme", RAY, "Sticks Admin", PLATFORM);
    expect(await sticks("acme")).toHaveLength(1);
    expect(await look()).toEqual([]);
    expect(await look(48)).toEqual([]);
  });

  it("tells once, in the senior chief's chat, that a new business and its chief are ready", async () => {
    await register("newco");
    expect(await look()).toEqual([]);
    await signIn("newco", RAY, "Sticks Owner", PLATFORM);
    const [chief] = await sticks("newco");
    expect(await look()).toEqual([readyNote("The newco company", [{ name: chief!.name, role: "chief of staff" }])]);
    expect(await look()).toEqual([]);
  });

  it("writes it to the senior chief of staff only, and never twice", async () => {
    await register("second");
    await signIn("second", RAY, "Sticks Owner", PLATFORM);
    await expect(look(0, async () => Promise.reject(new Error("the chat could not be written")))).rejects.toThrow("could not be written");
    expect(await look()).toHaveLength(1); // the one that failed comes at the next look
    const [senior] = (await handles.sql(`SELECT id FROM bots WHERE "spawnKey" = $1`, [SENIOR_CHIEF_SPAWN_KEY])) as Array<{ id: string }>;
    expect(notes.map((n) => n.stick)).toEqual([senior!.id]);
    expect(await look(48)).toEqual([]);
  });

  it("waits for the whole team, says after a day who is missing, and then that all are there", async () => {
    await register("cortex");
    await signIn("cortex", RAY, "Sticks Owner", PLATFORM);
    const team = await sticks("cortex");
    const designer = team.find((s) => s.description.startsWith("Designer\n"))!;
    await handles.sql(`UPDATE bots SET "computerId" = NULL WHERE id = $1`, [designer.id]);
    expect(await look()).toEqual([]);
    expect(await look(23)).toEqual([]);
    expect(await look(25)).toEqual([missingNote("The cortex company", ["designer"])]);
    expect(await look(60)).toEqual([]);
    await handles.sql(`UPDATE bots SET "computerId" = $2 WHERE id = $1`, [designer.id, designer.computerId]);
    const [ready, ...more] = await look(61);
    expect(more).toEqual([]);
    for (const s of team) expect(ready).toContain(`${s.name} (`);
    expect(ready).toContain("(dev lead)");
    expect(await look(62)).toEqual([]);
  });

  it("never speaks of a business where somebody else's Stick stands", async () => {
    // A customer who signed up and talks with the onboarding Stick; the platform's owner looks in from the platform address.
    const chat = { tenant: "globex", site: "globex.usesticks.com", company: "globex" };
    await startOnboardingSession(handles.sql, "onboarding-token-globex", AUTH_SECRET, new Date(), chat);
    await register("globex");
    await signIn("globex", "owner@globex.co", "Sticks Owner");
    await register("initech"); // a customer's business he never opened
    await signIn("initech", "owner@initech.co", "Sticks Owner");
    expect(await look()).toEqual([]);
    await signIn("globex", RAY, "Sticks Admin", PLATFORM);
    expect(await look()).toEqual([]);
    expect(await look(200)).toEqual([]);
  });

  it("words one Stick and a whole team as people say it", () => {
    expect(readyNote("Polaris", [{ name: "Naledi", role: "chief of staff" }])).toBe("Polaris is set up and its chief of staff, Naledi, is ready.");
    expect(readyNote("Cortex", [{ name: "Naledi", role: "chief of staff" }, { name: "Sipho", role: "designer" }, { name: "Anna", role: "marketer" }])).toBe(
      "Cortex is set up and its whole team is ready: Naledi (chief of staff), Sipho (designer) and Anna (marketer).",
    );
    expect(missingNote("Cortex", ["designer", "marketer"])).toBe(
      "Cortex was added a day ago and its team isn't complete yet. Still missing: the designer and the marketer. I'll tell you here when everybody is ready.",
    );
  });
});
