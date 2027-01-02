import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { installationsForStick } from "./github-app.js";
import { startOnboardingSession } from "./onboarding-sessions.js";
import { openPulsarSession } from "./pulsar-session.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// Several GitHub owners in one business, and one of them off (Ray 2026-12-27), on a real Postgres with the engine's own
// tables and routes. GitHub is a stand-in. All people and businesses are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "gh-owners";
const AUTH_SECRET = "auth-secret-for-tests-" + "gh-owners-gh-owners";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");

describe("the GitHub owners of a business, one by one", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  const tenants: Record<string, Tenant> = {};
  const sticks: Record<string, string> = {};
  const bearer: Record<string, string> = {};
  /** What GitHub answers to an uninstall, and which were asked. */
  let uninstall = 202;
  let asked: string[] = [];
  /** What GitHub knows of who signs in: both owners have Sticks, and they run both. */
  const theirs = [{ id: 5, account: { login: "acme", id: 50, type: "Organization" } }, { id: 6, account: { login: "acme-labs", id: 60, type: "Organization" } }];

  const signUp = async (tenant: string, users: Record<string, string>) => {
    const site = `${tenant}.usesticks.com`;
    const { stickId } = await startOnboardingSession(handles.sql, `onboarding-token-owners-${tenant}`, AUTH_SECRET, new Date(), { tenant, site, company: tenant, aiEnabled: true });
    const t = (tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY }));
    sticks[tenant] = stickId;
    for (const [user, role] of Object.entries(users)) {
      const s = await openPulsarSession(handles.sql, { user, role, tenant, guest: false } as never, AUTH_SECRET, new Date(), { orgId: t.orgId, spaceId: t.spaceId, userId: engineUserId(t, user), userPrefix: t.userPrefix, platform: t.platform });
      bearer[user] = `Bearer ${s.bearer}`;
    }
  };
  const request = async (method: string, path: string, authorization?: string, body?: unknown) => {
    const res = await handles.app.request(path, { method, headers: { "content-type": "application/json", origin: ORIGIN, ...(authorization ? { authorization } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // not every answer is JSON
    }
    return { status: res.status, body: json, text };
  };
  const owners = async (tenant: string) =>
    ((await handles.sql(`SELECT account FROM sticks_github_installs WHERE org_id = $1 ORDER BY installation_id`, [tenants[tenant]!.orgId])) as { account: string }[]).map((r) => r.account);
  /** Back from GitHub with this state, and the press on a button of the page that asks. */
  const back = (state: string, more = "") => handles.app.request(`/internal/github/setup?code=abc${more}&state=${encodeURIComponent(state)}`);
  const offerOn = (html: string) => /name="offer" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const press = (offer: string, answer: string) =>
    handles.app.request("/internal/github/setup", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://engine.example.com" }, body: new URLSearchParams({ offer, answer }).toString() });
  const stateFor = async (who: string, which: "url" | "owners" = "url") => new URL(String((await request("GET", "/internal/github/install-link", bearer[who])).body[which])).searchParams.get("state")!;
  const off = (who: string | undefined, installation: unknown) => request("POST", "/internal/github/disconnect", who && bearer[who], { installation });

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-owners-secrets-"));
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const files = { db_password: password, content_key: randomBytes(32).toString("base64"), engine_secret: ENGINE_SECRET, github_app_id: "1", github_app_private_key: key, github_app_slug: "sticks", github_app_client_id: "Iv1.made-up", github_app_client_secret: "made-up" };
    for (const [name, value] of Object.entries(files)) await writeFile(join(secrets, name), value);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-owners-data-"));
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const at = String(url);
      const say = (answer: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(answer), { status });
      if (at === "https://github.com/login/oauth/access_token") return say({ access_token: "ghu_1" });
      if (!at.startsWith("https://api.github.com")) return real(url as string, init);
      const path = at.slice("https://api.github.com".length);
      if (init?.method === "DELETE") {
        asked.push(path);
        if (uninstall === 0) throw new Error("no connection");
        return say({}, uninstall);
      }
      if (path.endsWith("/access_tokens")) return say({ token: `ghs_${path.split("/")[3]}`, expires_at: "2099-01-01T00:00:00Z" });
      if (path === "/user") return say({ id: 501 });
      if (path.startsWith("/user/installations?")) return say({ installations: theirs });
      if (/^\/user\/installations\/\d+\/repositories/.test(path)) return say({ repositories: [{ permissions: { admin: true } }] });
      if (path.startsWith("/installation/repositories")) return say({ total_count: 1, repositories: /ghs_7/.test(JSON.stringify(init?.headers)) ? [{ full_name: "juvo/app" }] : [{ full_name: "acme/site" }, { full_name: "acme/books" }] });
      return say({}, 404);
    });
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    await signUp("acme", { lebo: "owner", sam: "member" });
    await signUp("juvo", { ann: "owner" });
    await request("GET", "/internal/github/status", bearer.lebo); // makes the table
  }, 240_000);
  beforeEach(async () => {
    uninstall = 202;
    asked = [];
    await handles.sql(`DELETE FROM sticks_github_installs`);
    for (const [tenant, id, account] of [["acme", 5, "acme"], ["acme", 6, "acme-labs"], ["juvo", 7, "juvo"]] as const)
      await handles.sql(`INSERT INTO sticks_github_installs (org_id, installation_id, account) VALUES ($1, $2, $3)`, [tenants[tenant]!.orgId, id, account]);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await handles?.stop();
    await pg?.stop();
    for (const d of [secrets, dataDir]) if (d) await rm(d, { recursive: true, force: true });
  });

  it("names each owner with its id, only of the person's own business, and says who may change them", async () => {
    const lebo = await request("GET", "/internal/github/status", bearer.lebo);
    expect(lebo.body).toMatchObject({ configured: true, connected: true, accounts: ["acme", "acme-labs"], can_change: true });
    expect(lebo.body.installations).toEqual([{ id: "5", account: "acme" }, { id: "6", account: "acme-labs" }]);
    expect((await request("GET", "/internal/github/status", bearer.sam)).body).toMatchObject({ accounts: ["acme", "acme-labs"], can_change: false });
    expect((await request("GET", "/internal/github/status", bearer.ann)).body.installations).toEqual([{ id: "7", account: "juvo" }]);
    expect((await request("GET", "/internal/github/status")).status).toBe(401);
  });

  it("lists the business's own repositories for its owner to pick from, and for nobody else", async () => {
    expect((await request("GET", "/internal/github/repos", bearer.lebo)).body).toEqual({ repos: ["acme/books", "acme/site"] });
    expect((await request("GET", "/internal/github/repos", bearer.ann)).body).toEqual({ repos: ["juvo/app"] });
    for (const who of [bearer.sam, undefined, `Bearer ${ENGINE_SECRET}`]) expect((await request("GET", "/internal/github/repos", who)).status).toBe(401);
  });

  it("takes one owner off, at GitHub too, and the Sticks have the others at once", async () => {
    expect((await installationsForStick(handles.sql, sticks.acme!)).map((i) => i.account)).toEqual(["acme", "acme-labs"]);
    expect(await off("lebo", "5")).toMatchObject({ status: 200, body: { disconnected: "acme" } });
    expect(asked).toEqual(["/app/installations/5"]);
    expect((await installationsForStick(handles.sql, sticks.acme!)).map((i) => i.account)).toEqual(["acme-labs"]);
    expect(await owners("juvo")).toEqual(["juvo"]);
  });

  it("refuses a member, somebody signed out, the engine's own secret and another business's owner", async () => {
    expect((await off("sam", "5")).status).toBe(401);
    expect((await off(undefined, "5")).status).toBe(401);
    expect((await request("POST", "/internal/github/disconnect", `Bearer ${ENGINE_SECRET}`, { installation: "5" })).status).toBe(401);
    expect((await off("ann", "5")).status).toBe(404);
    expect((await off("lebo", "7")).status).toBe(404);
    for (const id of ["", "5; DROP", "../5", null, {}]) expect((await off("lebo", id)).status).toBe(400);
    expect(asked).toEqual([]);
    expect(await owners("acme")).toEqual(["acme", "acme-labs"]);
    expect(await owners("juvo")).toEqual(["juvo"]);
  });

  it("changes nothing when GitHub doesn't do it, and finishes when it was taken off there already", async () => {
    for (const answer of [500, 401, 0]) {
      uninstall = answer;
      const r = await off("lebo", "5");
      expect(r.status).toBe(502);
      expect(r.body.error).toMatch(/Nothing was changed/);
      expect(await owners("acme")).toEqual(["acme", "acme-labs"]);
    }
    uninstall = 404;
    expect((await off("lebo", "5")).status).toBe(200);
    expect(await owners("acme")).toEqual(["acme-labs"]);
  });

  it("GitHub's plain sign-in brings in an owner that has Sticks already, beside the one that is there", async () => {
    await handles.sql(`DELETE FROM sticks_github_installs WHERE installation_id = 5`);
    expect((await request("GET", "/internal/github/install-link", bearer.sam)).status).toBe(401);
    const link = new URL(String((await request("GET", "/internal/github/install-link", bearer.lebo)).body.owners));
    expect(link.origin + link.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(link.searchParams.get("client_id")).toBe("Iv1.made-up");
    // GitHub sends no installation id on this way.
    const asked = await (await back(link.searchParams.get("state")!)).text();
    // Only what would be new is asked about.
    expect(asked.match(/<li>.*?<span>(.*?)<\/span>/g)).toHaveLength(1);
    expect(await owners("acme")).toEqual(["acme-labs"]);
    expect((await press(offerOn(asked), "connect")).status).toBe(200);
    expect(await owners("acme")).toEqual(["acme", "acme-labs"]);
    // Nothing new: no question.
    const again = await (await back(await stateFor("lebo", "owners"))).text();
    expect(again).toContain("GitHub is connected");
    expect(offerOn(again)).toBe("");
  });

  it("the first Connect brings in owners that have Sticks already, as after a clean start", async () => {
    await handles.sql(`DELETE FROM sticks_github_installs WHERE account <> 'juvo'`);
    const link = new URL(String((await request("GET", "/internal/github/install-link", bearer.lebo)).body.url));
    expect(link.origin + link.pathname).toBe("https://github.com/login/oauth/authorize");
    const done = await (await press(offerOn(await (await back(link.searchParams.get("state")!)).text()), "connect")).text();
    expect(done).toContain("<b>acme</b>, <b>acme-labs</b>");
    expect(await owners("acme")).toEqual(["acme", "acme-labs"]);
    // From now on Connect is GitHub's page to put Sticks on one more.
    expect(String((await request("GET", "/internal/github/install-link", bearer.lebo)).body.url)).toMatch(/^https:\/\/github\.com\/apps\/sticks\/installations\/new\?state=/);
  });

  it("somebody without Sticks at GitHub goes on to the install page, once, and nothing is saved", async () => {
    await handles.sql(`DELETE FROM sticks_github_installs WHERE account <> 'juvo'`);
    const had = theirs.splice(0);
    try {
      const state = await stateFor("lebo");
      const res = await back(state);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toMatch(/^https:\/\/github\.com\/apps\/sticks\/installations\/new\?state=/);
      expect(await owners("acme")).toEqual([]);
      // Back from the install page with nothing new: said in words, never round again.
      for (const action of ["install", "request"]) expect((await back(state, `&setup_action=${action}`)).status).toBe(400);
      expect((await back("made-up")).status).toBe(400);
    } finally {
      theirs.push(...had);
    }
  });

  it("an owner another business holds stays there: the first Connect doesn't take it", async () => {
    await handles.sql(`DELETE FROM sticks_github_installs WHERE account <> 'juvo'`);
    await handles.sql(`UPDATE sticks_github_installs SET installation_id = 5, account = 'acme'`);
    const page = await (await back(await stateFor("lebo"))).text();
    expect(page).toContain("acme-labs");
    await press(offerOn(page), "connect");
    expect(await owners("acme")).toEqual(["acme-labs"]);
    expect(await owners("juvo")).toEqual(["acme"]);
  });

  // Ann sends her own business's link to somebody else, whose GitHub would come in.
  it("asks whose business it is before anything is saved, and only Connect saves", async () => {
    await handles.sql(`DELETE FROM sticks_github_installs`);
    const res = await back(await stateFor("ann"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const page = await res.text();
    expect(page).toContain("<h1>Connect your GitHub to juvo?</h1>");
    expect(page).toContain("acme-labs");
    expect(await owners("juvo")).toEqual([]);

    const no = await press(offerOn(page), "no");
    expect(no.status).toBe(200);
    expect(await no.text()).toContain("Nothing was connected");
    for (const [offer, answer] of [[offerOn(page), ""], ["", "connect"], [`${offerOn(page)}x`, "connect"], ["made.up", "connect"]] as const) await press(offer, answer);
    expect(await owners("juvo")).toEqual([]);
    expect(await owners("acme")).toEqual([]);

    expect(await (await press(offerOn(page), "connect")).text()).toContain("GitHub is connected");
    expect(await owners("juvo")).toEqual(["acme", "acme-labs"]);
    expect(await owners("acme")).toEqual([]);
  });

  it("a yes that comes after another business got the account changes nothing there", async () => {
    await handles.sql(`DELETE FROM sticks_github_installs`);
    const page = await (await back(await stateFor("ann"))).text();
    await press(offerOn(await (await back(await stateFor("lebo"))).text()), "connect");
    const late = await press(offerOn(page), "connect");
    expect(late.status).toBe(403);
    expect(await late.text()).toContain("already connected to another business");
    expect(await owners("juvo")).toEqual([]);
    expect(await owners("acme")).toEqual(["acme", "acme-labs"]);
  });
});
