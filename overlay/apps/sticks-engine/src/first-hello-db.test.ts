import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { firstHelloPass, helloText, SETUP_GUIDE, SETUP_PAGE, type SetupState } from "./first-hello.js";
import { ensureNewBusinessChief } from "./new-business-chief.js";
import { noteOnboardingWait } from "./onboarding-gate.js";
import { ensurePersonalizeOffer } from "./personalize.js";
import { registerTenant } from "./tenants.js";

// Ray 2027-01-01 ("i registered helios and i didnt pass through onboarding"), on a real Postgres: the chief of staff of a
// new business asks its owner about the business by itself, once, and stops once the plan is there.
const ORIGIN = "http://127.0.0.1:5173";
const KEY = randomBytes(32).toString("base64");
const OPEN: SetupState = { done: false, ready: 0, personal: false };

describe("a new chief of staff says hello", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-hello-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), "engine-secret-for-tests-1268");
    dataDir = await mkdtemp(join(tmpdir(), "sticks-hello-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  /** A new business with its chief, as the owner's first sign-in leaves it. */
  const business = async (tenant: string) => {
    const t = await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: KEY });
    const userId = `${tenant}/owner@${tenant}.co`;
    await handles.sql(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, 'Owner', $2, true, now(), now()) ON CONFLICT DO NOTHING`,
      [userId, `owner@${tenant}.co`],
    );
    const id = (await ensureNewBusinessChief(handles.sql, t, userId))!;
    return { id, spaceId: t.spaceId, userId };
  };
  const said: Array<{ id: string; text: string }> = [];
  const look = (states: Record<string, SetupState | undefined>, more: { freshOnly?: boolean; accounts?: () => Promise<unknown>; post?: () => Promise<void>; now?: () => Date } = {}) =>
    firstHelloPass(
      {
        query: handles.sql,
        state: async ({ id }) => states[id],
        businessName: async () => "Helios Foundry",
        postNote: async (stick, text) => {
          await more.post?.();
          said.push({ id: stick.id, text });
        },
        accounts: more.accounts ?? (async () => undefined),
        now: more.now,
      },
      more.freshOnly,
    );
  const heard = (id: string) => said.filter((s) => s.id === id).map((s) => s.text);
  const stick = async (id: string) => ((await handles.sql(`SELECT name, instructions FROM bots WHERE id = $1`, [id])) as Array<{ name: string; instructions: string }>)[0]!;

  it("asks the first question once, and its instructions say how to go on until the plan is there", async () => {
    const chief = await business("helios");
    const states = { [chief.id]: OPEN };
    expect((await stick(chief.id)).instructions).toContain(SETUP_GUIDE); // also before the hello, so no invite comes first
    expect(await ensurePersonalizeOffer(handles.sql, "UTC", async () => undefined)).toBe(0);
    expect(await look(states)).toBe(1);
    expect(await look(states)).toBe(0);
    expect(heard(chief.id)).toEqual([helloText((await stick(chief.id)).name, "Helios Foundry", OPEN)]);
    const before = (await stick(chief.id)).instructions;
    expect(before.split(SETUP_GUIDE)).toHaveLength(2);

    // The boards' note says the same in other words, so it isn't sent as well.
    const notes: string[] = [];
    const note = async (_s: unknown, text: string) => void notes.push(text);
    expect(await noteOnboardingWait(handles.sql, chief, "waiting", note)).toBe(false);
    // Nor is the owner asked to personalise it in the same breath.
    expect(await ensurePersonalizeOffer(handles.sql, "UTC", async () => undefined)).toBe(0);

    await noteOnboardingWait(handles.sql, chief, "done", note);
    const after = (await stick(chief.id)).instructions;
    expect(after).not.toContain("sticks-setup");
    expect(before.startsWith(after)).toBe(true);
    expect(await ensurePersonalizeOffer(handles.sql, "UTC", async () => undefined)).toBe(1);
    expect(notes).toEqual([]);
    expect(await look(states)).toBe(0);
  });

  it("says nothing to somebody who has written to it, and still knows how to ask", async () => {
    const chief = await business("talked");
    await handles.sql(
      `INSERT INTO messages (id, "threadId", role, blocks, seq, "authorUserId", "createdAt") SELECT $2, t.id, 'user', '[]'::jsonb, 1, $3, now() FROM threads t WHERE t."botId" = $1`,
      [chief.id, randomUUID(), chief.userId],
    );
    expect(await look({ [chief.id]: OPEN })).toBe(0);
    expect((await stick(chief.id)).instructions).toContain(SETUP_GUIDE);
  });

  it("says nothing where the plan stands, and asks nothing of somebody's own account", async () => {
    const [done, own] = [await business("planned"), await business("mylife")];
    expect(await look({ [done.id]: { ...OPEN, done: true }, [own.id]: { ...OPEN, personal: true } })).toBe(1);
    expect(heard(done.id)).toEqual([]);
    expect(heard(own.id)[0]).toMatch(/your first Stick\. What would you like help with first\?$/);
    for (const b of [done, own]) expect((await stick(b.id)).instructions).not.toContain("sticks-setup");
  });

  it("makes a new chief's Pulsar account when it has none, and tries again what didn't get there", async () => {
    const chief = await business("slow");
    const states: Record<string, SetupState | undefined> = {};
    expect(await look(states)).toBe(0);
    const accounts = async () => void (states[chief.id] = OPEN);
    await expect(look(states, { accounts, post: async () => Promise.reject(new Error("down")) })).rejects.toThrow("down");
    expect(await look(states, { freshOnly: true, now: () => new Date(Date.now() + 2 * 60 * 60_000) })).toBe(0); // no longer new: the slow look's
    expect(await look(states, { freshOnly: true })).toBe(1);
    expect(heard(chief.id)).toHaveLength(1);
  });

  it("is short, and sends the owner of ready answers to the page", () => {
    expect(helloText("Thandi", "Helios Foundry", OPEN).split("\n\n")[0]!.length).toBeLessThanOrEqual(190);
    expect(helloText("Thandi", "", OPEN)).toContain("at your business. A few questions first");
    const ready = helloText("Thandi", "Cortex Agency", { ...OPEN, ready: 8 });
    expect(ready).toContain(SETUP_PAGE);
    expect(ready).not.toContain("?");
    for (const text of [ready, SETUP_GUIDE, helloText("T", "", { ...OPEN, personal: true })]) expect(text).not.toMatch(/\bbots?\b|rokct|rakazo/i);
  });
});
