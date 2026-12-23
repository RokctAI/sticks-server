import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { markOurPhoneLines, OUR_PHONE_LINE } from "./phone-host.js";

// Agent queue item 482 on a real Postgres, through the app's own Vault calls: a phone login saved with our host stops
// showing it and still opens; another provider's keeps its host, and the person can still see and change it.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0482";
type Saved = { name: string; title: string; origin: string; preview?: { username?: string } };

describe("phone logins in the Vault, on a real database (agent queue item 482)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let cookie = "";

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
  /** Saves a login the way the app does (agent_sdk remote_stick_extras.dart addVaultItem). */
  const save = (title: string, host: string, username: string) =>
    rpc<Saved>("vault/put", {
      destination: { origin: `https://${host}`, auth: { type: "login" } },
      value: JSON.stringify({ fields: [{ label: "Username", value: username, hidden: false }, { label: "Password", value: "pw", hidden: true }] }),
      title,
    });
  const saved = async () =>
    Object.fromEntries((await rpc<Saved[]>("vault/list", {})).map((i) => [i.preview?.username ?? i.name, i.origin]));

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-phone-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-phone-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `phone-${Date.now()}@sticks.test`, password: "test-password-123", name: "Phone tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    if (secrets) await rm(secrets, { recursive: true, force: true });
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("marks the lines on a host that is or was ours, and leaves the rest as they were", async () => {
    await save("Phone line", "one.phone.example", "ours-now");
    await save("Phone line", "old.phone.example", "ours-before");
    await save("Phone line", "sip.provider.example", "theirs");
    await save("SARS", "sars.gov.za", "website");
    const ours = { host: "one.phone.example", known: ["one.phone.example", "old.phone.example"] };
    expect(await markOurPhoneLines(handles.sql, ours)).toBe(2);
    // The usernames come from the sealed values, so the logins still open.
    expect(await saved()).toEqual({
      "ours-now": OUR_PHONE_LINE,
      "ours-before": OUR_PHONE_LINE,
      theirs: "https://sip.provider.example",
      website: "https://sars.gov.za",
    });
    expect(await markOurPhoneLines(handles.sql, ours)).toBe(0);
  });

  it("a line from another provider can still be changed by the person", async () => {
    const line = (await rpc<Saved[]>("vault/list", {})).find((i) => i.preview?.username === "theirs")!;
    await rpc("vault/remove", { name: line.name });
    await save("Phone line", "sip2.provider.example", "theirs");
    expect((await saved()).theirs).toBe("https://sip2.provider.example");
  });
});
