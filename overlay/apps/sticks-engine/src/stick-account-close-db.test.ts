import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { boardSpawnKey, deleteSittingSticks } from "./boards.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { createLessonHost, destroyLessonHost } from "./lesson-host.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { closeGoneAccounts } from "./stick-account-close.js";
import { saveStickToken, stickToken } from "./stick-pulsar-accounts.js";
import { registerTenant } from "./tenants.js";

// Ray 2027-01-02: does a board Stick get a Pulsar account too? It does, and nothing switched it off after the meeting. The
// whole engine on a real Postgres with a stand-in for the businesses' Pulsar: Sticks go the ways they go live, the engine
// starts again (its start runs the 15-minute pass), and the test reads which accounts are still open.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1299";
const AUTH_SECRET = "auth-secret-for-tests-" + "1299";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

describe("the Pulsar account of a Stick that is gone, on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let databaseUrl: string;
  let handles: EngineHandles;
  let pulsar: Server;
  /** Each business's accounts, by Stick: open or not. */
  let accounts: Record<string, Record<string, boolean>>;
  /** Businesses whose Pulsar doesn't answer, and ones from before it knew the call. */
  let down: string[];
  let old: string[];
  const chiefs: Record<string, string> = {};
  const ACME = "acme.usesticks.com";
  const GLOBEX = "globex.usesticks.com";

  const start = async () => {
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: databaseUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
  };
  const close = () => closeGoneAccounts(handles.sql, ENGINE_SECRET);
  const token = (stick: string) => stickToken(handles.sql, stick, ENGINE_SECRET);
  /** A Stick beside a business's chief of staff, with its account and a token that has been here for an hour. */
  const stickAt = async (site: string, spawnKey: string | null = null) => {
    const id = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "createdAt", "updatedAt")
       SELECT $1, "spaceId", "userId", 'Lebo', 'Helper', 'You are Lebo.', color, $2, now(), now() FROM bots WHERE id = $3`,
      [id, spawnKey, chiefs[site]],
    );
    await account(site, id);
    return id;
  };
  const account = async (site: string, id: string) => {
    accounts[site]![id] = true;
    await saveStickToken(handles.sql, id, `${id}@sticks.local`, `stk_${id}`, ENGINE_SECRET);
    await handles.sql(`UPDATE sticks_pulsar_tokens SET updated_at = now() - interval '1 hour' WHERE stick_id = $1`, [id]);
  };
  const gone = (id: string) => handles.sql(`DELETE FROM bots WHERE id = $1`, [id]);

  beforeAll(async () => {
    accounts = { [ACME]: {}, [GLOBEX]: {} };
    down = [];
    old = [];
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { stick?: string; sticks?: string[] };
        const site = String(req.headers["x-sticks-site"]);
        const mine = accounts[site] ?? {};
        res.setHeader("content-type", "application/json");
        if (req.url === "/sticks/close" && down.includes(site)) {
          res.statusCode = 503;
          return res.end("{}");
        }
        let answer: Record<string, unknown> = { ok: false, reason: "not_found" };
        if (req.url === "/sticks/account") {
          mine[body.stick!] = true;
          answer = { ok: true, user: `${body.stick}@sticks.local`, token: `stk_${body.stick}` };
        } else if (req.url === "/sticks/close" && !old.includes(site)) {
          const closed = (body.sticks ?? []).filter((s) => s in mine);
          for (const s of closed) mine[s] = false;
          answer = { ok: true, closed };
        }
        res.end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;

    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    databaseUrl = uri.toString();
    secrets = await mkdtemp(join(tmpdir(), "sticks-close-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-close-data-"));
    await start();
    for (const tenant of ["acme", "globex"]) {
      const site = `${tenant}.usesticks.com`;
      await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY });
      await setTenantPulsar(handles.sql, tenant, pulsarUrl);
      const onboarding = await startOnboardingSession(handles.sql, `onboarding-token-${tenant}`, AUTH_SECRET, new Date(), { tenant, site, company: tenant, aiEnabled: true });
      await keepAsChiefOfStaff(handles.sql, onboarding.stickId, true);
      chiefs[site] = onboarding.stickId;
      await account(site, onboarding.stickId);
    }
  }, 600_000);

  beforeEach(() => {
    down = [];
    old = [];
  });

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    pulsar?.close();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("is switched off by the engine's own pass, in every way a Stick goes, and everybody else's stays open", async () => {
    const chair = await stickAt(ACME, boardSpawnKey("sitting-1", "chair"));
    const deleted = await stickAt(GLOBEX);
    const [space] = (await handles.sql(`SELECT "spaceId" AS id, "userId" AS owner FROM bots WHERE id = $1`, [chiefs[ACME]])) as Array<{ id: string; owner: string }>;
    const host = (await createLessonHost(handles.sql, { spaceId: space!.id, userId: space!.owner, lessonRunId: "run-1", lessonTitle: "Maths" })).id;
    await account(ACME, host);
    const stays = await stickAt(ACME);

    await deleteSittingSticks(handles.sql, [chair]);
    await destroyLessonHost(handles.sql, space!.id, "run-1");
    await gone(deleted);
    expect([accounts[ACME]![chair], accounts[ACME]![host], accounts[GLOBEX]![deleted]]).toEqual([true, true, true]);

    await handles.stop();
    await start();

    expect(accounts[ACME]).toMatchObject({ [chair]: false, [host]: false, [stays]: true, [chiefs[ACME]!]: true });
    expect(accounts[GLOBEX]).toMatchObject({ [deleted]: false, [chiefs[GLOBEX]!]: true });
    for (const id of [chair, host, deleted]) expect(await token(id)).toBeUndefined();
    expect(await token(stays)).toBe(`stk_${stays}`);
  }, 300_000);

  it("stays open for a Stick that was only archived, which works again when it is brought back", async () => {
    const away = await stickAt(ACME);
    await handles.sql(`UPDATE bots SET "archivedAt" = now() WHERE id = $1`, [away]);
    expect(await close()).toEqual([]);
    await handles.sql(`UPDATE bots SET "archivedAt" = NULL WHERE id = $1`, [away]);
    expect(accounts[ACME]![away]).toBe(true);
    expect(await token(away)).toBe(`stk_${away}`);
  });

  it("is tried again at the next pass when Pulsar didn't answer, or doesn't know the call yet", async () => {
    const chair = await stickAt(ACME, boardSpawnKey("sitting-2", "chair"));
    await deleteSittingSticks(handles.sql, [chair]);
    down = [ACME];
    expect(await close()).toEqual([]);
    down = [];
    old = [ACME, GLOBEX];
    expect(await close()).toEqual([]);
    expect(await token(chair)).toBe(`stk_${chair}`);
    old = [];
    expect(await close()).toEqual([chair]);
    expect(accounts[ACME]![chair]).toBe(false);
    expect(await close()).toEqual([]);
  });

  it("one business that doesn't answer holds up nobody else's", async () => {
    const ours = await stickAt(ACME);
    const theirs = await stickAt(GLOBEX);
    await gone(ours);
    await gone(theirs);
    down = [ACME];
    expect(await close()).toEqual([theirs]);
    expect([await token(ours), await token(theirs)]).toEqual([`stk_${ours}`, undefined]);
    down = [];
    expect(await close()).toEqual([ours]);
  });

  it("leaves a token alone that was handed over just now, before its Stick is there", async () => {
    const early = randomUUID();
    await saveStickToken(handles.sql, early, `${early}@sticks.local`, "stk_early", ENGINE_SECRET);
    accounts[ACME]![early] = true;
    expect(await close()).toEqual([]);
    expect([await token(early), accounts[ACME]![early]]).toEqual(["stk_early", true]);
    await handles.sql(`DELETE FROM sticks_pulsar_tokens WHERE stick_id = $1`, [early]);
  });

  it("a token that no business knows goes too", async () => {
    const nobodys = await stickAt(ACME);
    await gone(nobodys);
    delete accounts[ACME]![nobodys];
    expect(await close()).toEqual([]);
    expect(await token(nobodys)).toBeUndefined();
  });
});
