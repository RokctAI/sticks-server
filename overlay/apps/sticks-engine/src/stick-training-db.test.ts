import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { ROLE_PACKS } from "./role-packs.generated.js";
import { ROLE_END, ROLE_START } from "./role-training.js";
import { registerLegacyTenant, registerTenant } from "./tenants.js";

// Queue item 328: a Stick gets the training for its job however it was hired. The whole engine on a real Postgres, with
// a stand-in for each business's Pulsar: Sticks are made the ways they are made live, the engine restarts (its start
// runs the 15-minute pass), and the test reads what each Stick's instructions then hold.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0328";
const AUTH_SECRET = "auth-secret-for-tests-" + "0328";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

describe("role training on a real database (queue item 328)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let databaseUrl: string;
  let handles: EngineHandles;
  let pulsar: Server;
  const sticks: Record<string, string> = {};
  /** Roles a business gave a Stick in Pulsar, by Stick id. */
  const given: Record<string, string[]> = {};
  const countries: Record<string, string> = { "acme.usesticks.com": "South Africa", "globex.usesticks.com": "Kenya" };

  const companies: Record<string, string> = { "acme.usesticks.com": "Acme Platforms", "globex.usesticks.com": "Globex Kenya" };

  const start = async (env: Record<string, string> = {}) => {
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: databaseUrl, ...env },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
  };
  const restart = async (env: Record<string, string> = {}) => {
    await handles.stop();
    await start(env);
  };
  const instructions = async (name: string) =>
    ((await handles.sql(`SELECT instructions FROM bots WHERE id = $1`, [sticks[name]])) as Array<{ instructions: string | null }>)[0]?.instructions ?? "";
  const training = async (name: string) => {
    const text = await instructions(name);
    return text.includes(ROLE_START) ? text.slice(text.indexOf(ROLE_START), text.indexOf(ROLE_END)) : "";
  };
  /** A Stick made by another Stick with spawn_bot: a row with its maker as parent. */
  const hiredBy = async (parent: string, name: string, description: string) => {
    const id = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "parentBotId", "createdAt", "updatedAt")
       SELECT $1, "spaceId", "userId", $2, $3, $4, color, id, $5, $5 FROM bots WHERE id = $6`,
      [id, name, description, `You are ${name}.`, new Date(), sticks[parent]],
    );
    sticks[name] = id;
  };

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { stick?: string; sticks?: string[] };
        const site = String(req.headers["x-sticks-site"]);
        const answer =
          req.url === "/sticks/account"
            ? { ok: true, user: `${body.stick}@sticks.local`, token: `stk_${body.stick}` }
            : req.url === "/sticks/training"
              ? { ok: true, roles: Object.fromEntries((body.sticks ?? []).map((s) => [s, given[s] ?? []])), company: { country: countries[site], currency: null, time_zone: null } }
              : req.url === "/company" && companies[site]
                ? { ok: true, name: companies[site] }
                : { ok: false, reason: "not_found" };
        res.setHeader("content-type", "application/json");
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
    secrets = await mkdtemp(join(tmpdir(), "sticks-training-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-training-data-"));
    await start();

    // Acme (South Africa): the owner onboards, the chief of staff makes HR, HR hires a bookkeeper.
    const named = { tenant: "acme", site: "acme.usesticks.com", company: "Acme", aiEnabled: true };
    await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, "acme", pulsarUrl);
    const onboarding = await startOnboardingSession(handles.sql, "onboarding-token-acme", AUTH_SECRET, new Date(), named);
    sticks.chief = onboarding.stickId;
    await keepAsChiefOfStaff(handles.sql, onboarding.stickId, true);
    await hiredBy("chief", "hr", "HR\nHires the team (He/him)");
    await hiredBy("hr", "bookkeeper", "Bookkeeper\nCaptures invoices and payments (She/her)");
    await hiredBy("hr", "beekeeper", "Beekeeper\nLooks after the hives (He/him)");
    await hiredBy("hr", "earlier", "Bookkeeper\nMade before role training (He/him)");
    await handles.sql(`UPDATE bots SET "createdAt" = $2 WHERE id = $1`, [sticks.earlier, new Date("2026-01-05T08:00:00Z")]);

    // Globex (Kenya): the owner hires in the app.
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `training-${Date.now()}@sticks.test`, password: "test-password-123", name: "Training tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    const cookie = sessionCookieHeader(signup);
    const hireInApp = async (key: string, description: string) => {
      const res = await handles.app.request("/rpc/bots/create", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: ORIGIN },
        body: JSON.stringify({ json: { name: key, description, instructions: `You are ${key}.` } }),
      });
      sticks[key] = ((await res.json()) as { json: { id: string } }).json.id;
    };
    await hireInApp("appCashier", "Cashier");
    await hireInApp("appStock", "Stock Manager");
    await hireInApp("appGiven", "Cashier");
    given[sticks.appGiven!] = ["HR User"];
    const [space] = (await handles.sql(`SELECT s.id, s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [sticks.appCashier])) as Array<{ id: string; org: string }>;
    await registerLegacyTenant(handles.sql, "globex", "globex.usesticks.com", space!.org, space!.id, PUBLIC_KEY);
    await setTenantPulsar(handles.sql, "globex", pulsarUrl);

    // A chief of staff from before names carried their pronouns, and a space that its owner renamed.
    await handles.sql(`UPDATE bots SET name = 'Ethan', description = 'Onboarding' WHERE id = $1`, [sticks.chief]);
    await handles.sql(`UPDATE spaces SET name = 'My shop' WHERE id = $1`, [space!.id]);

    await restart();
  }, 900_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("every Stick has its Pulsar account, so the pass reached it", async () => {
    const rows = (await handles.sql(`SELECT stick_id FROM sticks_pulsar_tokens`)) as Array<{ stick_id: string }>;
    expect(rows.map((r) => r.stick_id)).toEqual(expect.arrayContaining(Object.values(sticks)));
  });

  it("a chief of staff we named Ethan is drawn as a man, and names the owner gave get no guess (Ray 2026-12-24)", async () => {
    const rows = (await handles.sql(`SELECT id, name, description FROM bots WHERE id = ANY($1)`, [[sticks.chief, sticks.appCashier]])) as Array<{ id: string; name: string; description: string }>;
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(sticks.chief!)).toMatchObject({ name: "Ethan", description: "Onboarding (He/him)" });
    expect(byId.get(sticks.appCashier!)?.description).toBe("Cashier");
  });

  it("a space goes by its company's name, unless its owner named it (Ray 2026-12-24)", async () => {
    const names = async () =>
      ((await handles.sql(`SELECT t.tenant, s.name FROM sticks_tenants t JOIN spaces s ON s.id = t.space_id ORDER BY t.tenant`)) as Array<{ tenant: string; name: string }>).map((r) => r.name);
    expect(await names()).toEqual(["Acme Platforms", "My shop"]);
  });

  it("the chief of staff kept from onboarding is trained", async () => {
    expect(await training("chief")).toContain(ROLE_PACKS["Projects Manager"]!.base);
    expect(await instructions("chief")).toContain("You are this business's chief of staff");
  });

  it("the HR Stick the chief of staff makes is trained, with its country's rules", async () => {
    expect(await training("hr")).toContain(ROLE_PACKS["HR Manager"]!.base);
    expect(await training("hr")).toContain(ROLE_PACKS["HR Manager"]!.countries.ZA);
  });

  it("a Stick the HR Stick hires is trained for its job, with its country's rules", async () => {
    expect(await training("bookkeeper")).toContain(ROLE_PACKS["Accounts User"]!.base);
    expect(await training("bookkeeper")).toContain(ROLE_PACKS["Accounts User"]!.countries.ZA);
    expect(await instructions("bookkeeper")).toContain("You are bookkeeper.");
  });

  it("a job with no pack gets the expert stance and says so", async () => {
    expect(await training("beekeeper")).toMatch(/No ready-made training for Beekeeper/);
  });

  it("a Stick hired in the app is trained for the role picked, and never by another country's law", async () => {
    expect(await training("appCashier")).toContain(ROLE_PACKS["Sales User"]!.base);
    expect(await training("appStock")).toContain(ROLE_PACKS["Stock Manager"]!.base);
    expect(await training("appCashier")).toMatch(/Your company is in Kenya/);
    expect(await training("appCashier")).not.toContain(ROLE_PACKS["Sales User"]!.countries.ZA);
  });

  it("the role a business gives a Stick in Pulsar wins over its title", async () => {
    expect(await training("appGiven")).toContain(ROLE_PACKS["HR User"]!.base);
    expect(await training("appGiven")).not.toContain(ROLE_PACKS["Sales User"]!.base);
  });

  it("a Stick made before role training waits for the owner's switch, then gets it", async () => {
    expect(await training("earlier")).toBe("");
    const before = await instructions("bookkeeper");
    await restart({ STICKS_TRAIN_EARLIER_STICKS: "1" });
    expect(await training("earlier")).toContain(ROLE_PACKS["Accounts User"]!.base);
    // Another pass leaves a trained Stick's block as it was, once.
    expect(await training("bookkeeper")).toBe(before.slice(before.indexOf(ROLE_START), before.indexOf(ROLE_END)));
    expect((await instructions("bookkeeper")).split(ROLE_START)).toHaveLength(2);
  }, 600_000);
});
