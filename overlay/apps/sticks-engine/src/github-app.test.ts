import { generateKeyPairSync, createVerify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { toolRequiresApproval } from "../../../packages/core/src/runs/action-approval.ts";
import {
  appJwt,
  GITHUB_OPS,
  githubCall,
  GithubError,
  githubStatus,
  holdsKeys,
  KEY_TAKEN_OUT,
  outsideJob,
  InstallationTokens,
  installLink,
  runGithubTool,
  foundInstallations,
  keepInstallations,
  shapeReply,
  signState,
  verifyState,
  type Fetch,
  type JobPass,
  withinJob,
} from "./github-app.js";
import { GITHUB_TOOL_NAMES, hiddenStickTools, stickToolRequest } from "./stick-tools.js";

/** Back from GitHub, and then the press on Connect (github-connect-page.ts). */
async function connect(query: Parameters<typeof foundInstallations>[0], ...rest: Parameters<typeof foundInstallations> extends [unknown, ...infer R] ? R : never): Promise<string[]> {
  const { held, fresh } = await foundInstallations(query, ...rest);
  return keepInstallations(query, rest[2], [...held, ...fresh]);
}

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const config = { appId: "12345", privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(), slug: "sticks", clientId: "Iv1.abc", clientSecret: "cs" };

type Seen = { url: string; method?: string; headers?: Record<string, string>; body?: string };
function fakeGithub(routes: Record<string, { status?: number; body: unknown }>) {
  const seen: Seen[] = [];
  const fetcher: Fetch = async (url, init) => {
    seen.push({ url, ...init });
    const key = `${init?.method ?? "GET"} ${url.replace("https://api.github.com", "")}`;
    const hit = routes[key];
    const status = hit ? (hit.status ?? 200) : 404;
    const text = JSON.stringify(hit ? hit.body : { message: "Not Found" });
    return { ok: status < 300, status, json: async () => JSON.parse(text), text: async () => text };
  };
  return { fetcher, seen };
}

function installsQuery(installation?: string, boundTo: Record<string, string> = {}) {
  const writes: unknown[][] = [];
  const query = async (text: string, values: unknown[] = []) => {
    if (text.startsWith("CREATE TABLE") || text.startsWith("ALTER TABLE")) return [];
    if (text.includes("information_schema.key_column_usage")) return [{ n: 2 }];
    if (text.startsWith("SELECT org_id FROM sticks_github_installs")) {
      const owner = boundTo[String(values[0])];
      return owner ? [{ org_id: owner }] : [];
    }
    if (text.startsWith("INSERT INTO sticks_github_installs")) {
      const owner = boundTo[String(values[1])];
      if (owner && owner !== values[0]) return [];
      writes.push(values);
      return [{ installation_id: values[1] }];
    }
    if (text.includes("FROM bots b")) return installation ? [{ id: installation, account: "CompanyA" }] : [];
    throw new Error(`unexpected: ${text}`);
  };
  return { query, writes };
}

/** A job somebody pressed Start on. */
const jobIn = (repo: string, more: Partial<JobPass> = {}): JobPass => ({ repo, change: "draft", branch: null, pr: null, done: false, ...more });
const TOKEN = { "POST /app/installations/77/access_tokens": { body: { token: "ghs_1", expires_at: "2099-01-01T00:00:00Z" } } };

describe("GitHub through the Sticks GitHub App", () => {
  it("signs the App JWT with the private key, iss = App id, at most 10 minutes", () => {
    const now = Date.parse("2026-12-06T12:00:00Z");
    const [h, b, s] = appJwt(config, now).split(".") as [string, string, string];
    const claims = JSON.parse(Buffer.from(b, "base64url").toString());
    expect(claims.iss).toBe("12345");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(claims.iat).toBeLessThan(now / 1000);
    expect(createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
  });

  it("caches installation tokens until five minutes before they expire", async () => {
    let now = Date.parse("2026-12-06T12:00:00Z");
    const gh = fakeGithub({ "POST /app/installations/77/access_tokens": { body: { token: "ghs_1", expires_at: "2026-12-06T13:00:00Z" } } });
    const tokens = new InstallationTokens(config, gh.fetcher, () => now);
    expect(await tokens.token("77")).toBe("ghs_1");
    expect(await tokens.token("77")).toBe("ghs_1");
    expect(gh.seen).toHaveLength(1);
    now = Date.parse("2026-12-06T12:56:00Z");
    await tokens.token("77");
    expect(gh.seen).toHaveLength(2);
  });

  it("the install state ties an install to one organization and expires", () => {
    const now = Date.parse("2026-12-06T12:00:00Z");
    const link = { org: "org_1", by: "acme/lebo@acme.example" };
    const state = signState(link, "secret", now);
    expect(verifyState(state, "secret", now)).toEqual(link);
    expect(verifyState(state, "other", now)).toBeUndefined();
    expect(verifyState(state.replace(/^[^.]+/, Buffer.from("org_2").toString("base64url")), "secret", now)).toBeUndefined();
    expect(verifyState(state, "secret", now + 2 * 3600_000)).toBeUndefined();
    // Who made it can't be changed either, and nothing may be left out.
    const [org, , exp, mac] = state.split(".");
    expect(verifyState([org, Buffer.from("acme/ben").toString("base64url"), exp, mac].join("."), "secret", now)).toBeUndefined();
    expect(verifyState([org, exp, mac].join("."), "secret", now)).toBeUndefined();
    expect(installLink(config, link, "secret")).toMatch(/^https:\/\/github\.com\/apps\/sticks\/installations\/new\?state=/);
  });

  // The installer's own list: user A manages installation 77 only, an organization's, as admin of both its repos.
  const repos = (...admin: boolean[]) => ({ body: { total_count: admin.length, repositories: admin.map((a) => ({ permissions: { admin: a } })) } });
  const userA = {
    "POST https://github.com/login/oauth/access_token": { body: { access_token: "ghu_A" } },
    "GET /user": { body: { id: 501 } },
    "GET /user/installations?per_page=100&page=1": { body: { installations: [{ id: 77, account: { login: "CompanyA", id: 9, type: "Organization" } }] } },
    "GET /user/installations/77/repositories?per_page=100&page=1": repos(true, true),
    "POST /app/installations/77/access_tokens": { body: { token: "ghs_77", expires_at: "2099-01-01T00:00:00Z" } },
    "GET /installation/repositories?per_page=1": { body: { total_count: 2, repositories: [] } },
  };

  it("saves an installation the installing user can manage, with their OAuth code", async () => {
    const db = installsQuery();
    const gh = fakeGithub(userA);
    expect(await connect(db.query, gh.fetcher, config, "org_A", "77", "code1")).toEqual(["CompanyA"]);
    expect(db.writes[0]).toEqual(["org_A", "77", "CompanyA"]);
    expect(gh.seen[0]?.body).toContain('"client_secret":"cs"');
    expect(gh.seen[1]?.headers?.authorization).toBe("Bearer ghu_A");
  });

  it("finds without saving: what is new waits for a yes, what the company has already is told apart", async () => {
    const two = { ...userA, "GET /user/installations?per_page=100&page=1": { body: { installations: [{ id: 77, account: { login: "CompanyA" } }, { id: 79, account: { login: "ann", id: 501, type: "User" } }] } } };
    const db = installsQuery(undefined, { "77": "org_A" });
    expect(await foundInstallations(db.query, fakeGithub(two).fetcher, config, "org_A", "79", "code1")).toEqual({ held: [{ id: "77", account: "CompanyA" }], fresh: [{ id: "79", account: "ann" }] });
    expect(db.writes).toHaveLength(0);
  });

  it("one that another company got before the press stays there", async () => {
    const db = installsQuery(undefined, { "77": "org_B" });
    await expect(keepInstallations(db.query, "org_A", [{ id: "77", account: "CompanyA" }])).rejects.toThrow(/another business/);
    expect(await keepInstallations(db.query, "org_A", [{ id: "77", account: "CompanyA" }, { id: "79", account: "ann" }])).toEqual(["ann"]);
    expect(db.writes).toEqual([["org_A", "79", "ann"]]);
  });

  it("cross-tenant: an admin of company A cannot bind company B's installation by changing the id", async () => {
    const db = installsQuery();
    const gh = fakeGithub(userA);
    // 78 is company B's installation of the same App: real, but not in user A's list.
    await expect(connect(db.query, gh.fetcher, config, "org_A", "78", "code1")).rejects.toThrow(/not one you can manage/);
    expect(db.writes).toHaveLength(0);
  });

  it("cross-tenant: an installation already bound to another company is refused, even for a user who can manage it", async () => {
    const db = installsQuery(undefined, { "77": "org_B" });
    await expect(connect(db.query, fakeGithub(userA).fetcher, config, "org_A", "77", "code1")).rejects.toThrow(/another company/);
    expect(db.writes).toHaveLength(0);
    // The same company connecting again is fine.
    const again = installsQuery(undefined, { "77": "org_A" });
    await connect(again.query, fakeGithub(userA).fetcher, config, "org_A", "77", "code2");
    expect(again.writes).toHaveLength(1);
  });

  // Ray 2026-12-14: he connected RokctAI first, then sticksplatform; only the second showed.
  it("one company holds several GitHub accounts, and an install GitHub sent no id for is still saved", async () => {
    const two = {
      ...userA,
      "GET /user/installations?per_page=100&page=1": {
        body: { installations: [{ id: 77, account: { login: "CompanyA" } }, { id: 79, account: { login: "CompanyA-labs", id: 501, type: "User" } }] },
      },
    };
    const db = installsQuery(undefined, { "80": "org_B" });
    expect(await connect(db.query, fakeGithub(two).fetcher, config, "org_A", "79", "code1")).toEqual(["CompanyA", "CompanyA-labs"]);
    expect(db.writes).toEqual([["org_A", "77", "CompanyA"], ["org_A", "79", "CompanyA-labs"]]);
    const none = installsQuery();
    expect(await connect(none.query, fakeGithub(two).fetcher, config, "org_A", "", "code1", "update")).toHaveLength(2);
  });

  // The list GitHub gives also holds accounts where the person may only read one repo.
  it("someone who works on a few of an account's repos can't connect it for a company", async () => {
    const list = "GET /user/installations/77/repositories?per_page=100&page=1";
    for (const [what, routes] of [
      ["admin of one repo, a writer on the other", { [list]: repos(true, false) }],
      ["admin of the only repo they see, of two", { [list]: repos(true) }],
      ["sees none", { [list]: repos() }],
      ["GitHub will not say", { [list]: { status: 403, body: { message: "Forbidden" } } }],
      ["another person's own account", { "GET /user/installations?per_page=100&page=1": { body: { installations: [{ id: 77, account: { login: "ben", id: 502, type: "User" } }] } } }],
    ] as const) {
      for (const id of ["77", ""]) {
        const db = installsQuery();
        await expect(connect(db.query, fakeGithub({ ...userA, ...routes }).fetcher, config, "org_A", id, "code1"), what).rejects.toThrow(/Only the owner of that GitHub account/);
        expect(db.writes, what).toHaveLength(0);
      }
    }
  });

  it("an account they only work on is left out, and their own still connects", async () => {
    const routes = {
      ...userA,
      "GET /user/installations?per_page=100&page=1": {
        body: { installations: [{ id: 77, account: { login: "client", id: 9, type: "Organization" } }, { id: 79, account: { login: "ann", id: 501, type: "User" } }] },
      },
      "GET /user/installations/77/repositories?per_page=100&page=1": repos(true, false),
    };
    const db = installsQuery();
    expect(await connect(db.query, fakeGithub(routes).fetcher, config, "org_A", "79", "code1")).toEqual(["ann"]);
    expect(db.writes).toEqual([["org_A", "79", "ann"]]);
  });

  it("reads every page of repos, and says so when GitHub is down", async () => {
    const many = Array.from({ length: 100 }, () => true);
    const paged = { ...userA, "GET /user/installations/77/repositories?per_page=100&page=1": repos(...many), "GET /installation/repositories?per_page=1": { body: { total_count: 102 } } };
    const page2 = "GET /user/installations/77/repositories?per_page=100&page=2";
    expect(await connect(installsQuery().query, fakeGithub({ ...paged, [page2]: repos(true, true) }).fetcher, config, "org_A", "77", "c")).toEqual(["CompanyA"]);
    await expect(connect(installsQuery().query, fakeGithub({ ...paged, [page2]: repos(true, false) }).fetcher, config, "org_A", "77", "c")).rejects.toThrow(/Only the owner/);
    const down = { ...userA, "GET /user/installations/77/repositories?per_page=100&page=1": { status: 503, body: {} } };
    await expect(connect(installsQuery().query, fakeGithub(down).fetcher, config, "org_A", "77", "c")).rejects.toThrow(/did not answer/);
  });

  it("an install waiting for an org owner's approval says so and saves nothing", async () => {
    const db = installsQuery(undefined, { "77": "org_B" });
    await expect(connect(db.query, fakeGithub(userA).fetcher, config, "org_A", "", "code1", "request")).rejects.toThrow(/owner/);
    expect(db.writes).toHaveLength(0);
  });

  it("no code, a refused code or a malformed id saves nothing", async () => {
    const db = installsQuery();
    await expect(connect(db.query, fakeGithub(userA).fetcher, config, "org_A", "77", "")).rejects.toThrow(/sign-in code/);
    await expect(connect(db.query, fakeGithub({}).fetcher, config, "org_A", "77", "bad")).rejects.toThrow(/did not accept/);
    await expect(connect(db.query, fakeGithub(userA).fetcher, config, "org_A", "7; DROP", "code1")).rejects.toThrow(/installation_id/);
    expect(db.writes).toHaveLength(0);
  });

  it("maps the tools to GitHub calls and refuses bad names and paths", () => {
    expect(githubCall("list_repos", {}).path).toBe("/installation/repositories?per_page=100");
    expect(githubCall("read_file", { owner: "RokctAI", repo: "research", path: "notes/market.md", ref: "main" }).path).toBe("/repos/RokctAI/research/contents/notes/market.md?ref=main");
    const w = githubCall("write_file", { owner: "o", repo: "r", path: "a.md", content: "héllo", message: "Add a" });
    expect(w.method).toBe("PUT");
    expect(Buffer.from(String(w.body!.content), "base64").toString()).toBe("héllo");
    expect(() => githubCall("get_repo", { owner: "../x", repo: "r" })).toThrow(/owner/);
    expect(() => githubCall("read_file", { owner: "o", repo: "r", path: "../../etc" })).toThrow(/path/);
    expect(() => githubCall("delete_repo", { owner: "o", repo: "r" })).toThrow(/unknown/);
  });

  it("returns a file as text, so a Stick can read research in a repo", async () => {
    const db = installsQuery("77");
    const gh = fakeGithub({
      "POST /app/installations/77/access_tokens": { body: { token: "ghs_1", expires_at: "2099-01-01T00:00:00Z" } },
      "GET /repos/RokctAI/research/contents/market.md": { body: { encoding: "base64", path: "market.md", sha: "abc", size: 5, content: Buffer.from("# Mkt").toString("base64") } },
    });
    const tokens = new InstallationTokens(config, gh.fetcher);
    const out = await runGithubTool({ query: db.query, fetcher: gh.fetcher, tokens, installHint: "" }, "stick_1", "read_file", { owner: "RokctAI", repo: "research", path: "market.md" }, jobIn("RokctAI/research"));
    expect(out).toEqual({ path: "market.md", sha: "abc", size: 5, text: "# Mkt" });
    expect(gh.seen[1]?.headers?.authorization).toBe("Bearer ghs_1");
  });

  it("does not open a file that holds passwords or keys, by its own name or through a link", async () => {
    for (const path of [".env", "/.env", "app/.env.production", ".ENV", "./.env", ".env/production.env", "deploy/live.env", ".envrc", ".npmrc", "certs/site.pem", "id_rsa", "android/upload.jks", "aws/credentials", ".env/APPLE_SETUP.md", ".aws/config", ".ssh/known_hosts", "config/secrets.yaml", "play_store_service_account.json", "service-account.json", "app-firebase-adminsdk-1a2b.json", "android/key.properties", "infra/prod.tfvars", "AuthKey_AB12.p8"]) {
      expect(holdsKeys(path), path).toBe(true);
      expect(() => githubCall("read_file", { owner: "o", repo: "r", path }), path).toThrow(/passwords or keys/);
    }
    for (const path of ["", "README.md", ".env.example", "app/.env.sample", "src/env.ts", "docs/environment.md", "src/credentials/index.ts", "keys.md", ".github/workflows/sync-secrets.yml", "docs/secrets.md", "src/service-account.ts", "package.json"]) expect(holdsKeys(path), path).toBe(false);
    const db = installsQuery("77");
    const gh = fakeGithub({
      "POST /app/installations/77/access_tokens": { body: { token: "ghs_1", expires_at: "2099-01-01T00:00:00Z" } },
      "GET /repos/RokctAI/research/contents/notes.md": { body: { encoding: "base64", path: ".env", sha: "abc", size: 5, content: Buffer.from("KEY=made-up").toString("base64") } },
    });
    const read = (path: string) => runGithubTool({ query: db.query, fetcher: gh.fetcher, tokens: new InstallationTokens(config, gh.fetcher), installHint: "" }, "stick_1", "read_file", { owner: "RokctAI", repo: "research", path }, jobIn("RokctAI/research"));
    await expect(read(".env")).rejects.toMatchObject({ status: 403 });
    expect(gh.seen).toHaveLength(0);
    await expect(read("notes.md")).rejects.toThrow(/passwords or keys/);
  });

  /** One file of a repo as GitHub gives it, read by a Stick. */
  const readOne = async (file: Record<string, unknown>, args: Record<string, unknown> = {}, opened?: (f: unknown) => Record<string, unknown>, more: Parameters<typeof fakeGithub>[0] = {}) => {
    const gh = fakeGithub({ ...TOKEN, "GET /repos/o/site/contents/a": { body: { type: "file", encoding: "base64", path: "a", sha: "a".repeat(40), size: 5, ...file } }, ...more });
    const deps = { query: installsQuery("77").query, fetcher: gh.fetcher, tokens: new InstallationTokens(config, gh.fetcher), installHint: "", ...(opened ? { openFile: async (_stick: string, f: unknown) => opened(f) } : {}) };
    return (await runGithubTool(deps, "s", "read_file", { owner: "o", repo: "site", path: "a", ...args }, jobIn("o/site"))) as Record<string, unknown>;
  };
  const b64 = (text: string) => Buffer.from(text, "latin1").toString("base64");

  it("a key that stands in an ordinary file never reaches a Stick, and is not written over", async () => {
    // Made up, and put together here so that no scanner takes them for real ones.
    const made = ["sk_" + "live_" + "a1B2".repeat(6), "gh" + "p_" + "a1B2".repeat(9), "AK" + "IA" + "ABCD1234".repeat(2)];
    for (const key of made) {
      const out = await readOne({ content: b64(`const k = "${key}";\nrun();`) });
      expect(out.text, key.slice(0, 4)).toBe(`const k = "${KEY_TAKEN_OUT}";\nrun();`);
      expect(JSON.stringify(out)).not.toContain(key);
      expect(out.left_out).toMatch(/A key stands in this file/);
    }
    await expect(readOne({ content: b64("notes\n-----BEGIN " + "RSA PRIVATE KEY-----\nabc") })).rejects.toThrow(/passwords or keys/);
    expect(() => githubCall("write_file", { owner: "o", repo: "r", path: "a", message: "m", content: `k = "${KEY_TAKEN_OUT}"` })).toThrow(/Nothing was written/);
    // Ordinary code is left alone.
    const code = "key_performance_indicators = task-list-with-a-long-name + sk-learn-pipeline-for-forecasts";
    expect((await readOne({ content: b64(code) })).text).toBe(code);
  });

  it("a long file is read in pieces, and none of it is lost", async () => {
    const text = Array.from({ length: 3000 }, (_, i) => `line ${i} "x"`).join("\n");
    let got = "";
    for (let start: number | undefined = 0, times = 0; start !== undefined; times++) {
      const out = await readOne({ content: b64(text), size: text.length }, { start });
      expect(JSON.stringify(out).length).toBeLessThan(12_000);
      got += out.text;
      start = out.read_on_from as number | undefined;
      expect(times).toBeLessThan(20);
    }
    expect(got).toBe(text);
  });

  it("a PDF in a repo is opened, not read as letters; above 1 MB its content is fetched by itself", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const open = (f: unknown) => (seen.push(f as Record<string, unknown>), { file: "a", kind: "PDF", text: "Film width 320 mm" });
    expect(await readOne({ content: b64("%PDF-1.7 x") }, { page: 2 }, open)).toMatchObject({ path: "a", kind: "PDF", text: "Film width 320 mm" });
    expect(seen[0]).toMatchObject({ name: "a", from: "repo", page: 2 });
    const big = { encoding: "none", content: "", size: 2_000_000 };
    const blob = { [`GET /repos/o/site/git/blobs/${"a".repeat(40)}`]: { body: { encoding: "base64", content: b64("%PDF-1.7 big") } } };
    expect(await readOne(big, {}, open, blob)).toMatchObject({ kind: "PDF" });
    expect(Buffer.from(seen[1]!.data as Uint8Array).toString()).toBe("%PDF-1.7 big");
    expect(await readOne({ encoding: "none", content: "", size: 21 * 1024 * 1024 }, {}, open)).toMatchObject({ opened: false });
    expect(await readOne({ content: b64("RIFF\0\0\0CDR") }, {}, open)).toMatchObject({ opened: false, why: expect.stringContaining("not a text") });
    expect(seen).toHaveLength(2);
  });

  it("when GitHub finds nothing, the Stick hears what to look at next", async () => {
    const no = { body: { message: "Not Found" }, status: 404 };
    await expect(readOne({}, {}, undefined, { "GET /repos/o/site/contents/a": no })).rejects.toThrow(/no a there.*github_list_files/);
    const ask = async (op: string, args: Record<string, unknown>, path: string, answer: { body: unknown; status?: number }) => {
      const gh = fakeGithub({ ...TOKEN, [`GET ${path}`]: answer });
      return runGithubTool({ query: installsQuery("77").query, fetcher: gh.fetcher, tokens: new InstallationTokens(config, gh.fetcher), installHint: "" }, "s", op, { owner: "o", repo: "site", ...args }, jobIn("o/site"));
    };
    await expect(ask("list_files", { ref: "master" }, "/repos/o/site/git/trees/master?recursive=1", no)).rejects.toThrow(/no branch or commit master.*github_get_repo/);
    await expect(ask("get_repo", {}, "/repos/o/site", no)).rejects.toThrow(/github_list_repos/);
    await expect(ask("get_repo", {}, "/repos/o/site", { body: { message: "API rate limit exceeded" }, status: 403 })).rejects.toThrow(/ask so often/);
  });

  it("a run is offered only the GitHub tools it can use", () => {
    const closed = (now: Parameters<typeof outsideJob>[0]) => GITHUB_TOOL_NAMES.filter((name) => !outsideJob(now).includes(name));
    expect(closed("none")).toEqual(["github_start_code_job", "github_list_repos"]);
    expect(closed("draft")).toEqual(GITHUB_TOOL_NAMES);
    expect(closed("after").sort()).toEqual(["github_get_checks", "github_get_pull_request", "github_list_repos", "github_merge_pull_request", "github_start_code_job"]);
    expect(closed("look")).toEqual(expect.arrayContaining(["github_list_files", "github_read_file", "github_finish_code_job"]));
    expect(closed("look")).not.toContain("github_write_file");
    // What is offered is what the job lets through, so an offered tool is never refused for the want of a Start.
    for (const op of GITHUB_OPS.filter((o) => closed("look").includes(`github_${o}`) && o !== "list_repos")) expect(() => withinJob(op, { owner: "o", repo: "site", pull_number: "4" }, jobIn("o/site", { change: "look" })), op).not.toThrow();
  });

  it("does nothing in a repo without a started job, but lists the repos", async () => {
    const gh = fakeGithub({ ...TOKEN, "GET /installation/repositories?per_page=100&page=1": { body: { repositories: [{ full_name: "o/site", private: true, description: "The website" }] } } });
    const deps = { query: installsQuery("77").query, fetcher: gh.fetcher, tokens: new InstallationTokens(config, gh.fetcher), installHint: "" };
    expect(await runGithubTool(deps, "s", "list_repos", {})).toEqual([{ full_name: "o/site", private: true, description: "The website" }]);
    const before = gh.seen.length;
    for (const op of GITHUB_OPS.filter((o) => o !== "list_repos")) await expect(runGithubTool(deps, "s", op, { owner: "o", repo: "site" }), op).rejects.toThrow(/github_start_code_job.*Nothing was done/);
    expect(gh.seen).toHaveLength(before);
  });

  it("holds every tool to what the person started", () => {
    const at = { owner: "o", repo: "Site" };
    const no = (op: string, args: Record<string, unknown>, job: JobPass) => expect(() => withinJob(op, { ...at, ...args }, job), op).toThrow(GithubError);
    // Another repo.
    no("read_file", { repo: "other" }, jobIn("o/site"));
    expect(withinJob("read_file", { ...at, path: "a" }, jobIn("o/site"))).toMatchObject({ path: "a" });
    // Only look: every write is refused, also a merge.
    for (const op of ["write_file", "create_branch", "create_pull_request", "create_issue", "comment_on_issue", "merge_pull_request"]) no(op, { branch: "x", pull_number: "4" }, jobIn("o/site", { change: "look", branch: "stick/x", pr: 4 }));
    // Its branch is its own, one for each job, and what the model names as a branch never counts.
    no("write_file", { path: "a.md", branch: "main" }, jobIn("o/site"));
    expect(withinJob("create_branch", { ...at, branch: "main" }, jobIn("o/site")).branch).toBe("stick/main");
    expect(withinJob("create_branch", { ...at, branch: "refs/heads/stick/fix" }, jobIn("o/site")).branch).toBe("stick/fix");
    no("create_branch", { branch: "two" }, jobIn("o/site", { branch: "stick/one" }));
    const working = jobIn("o/site", { branch: "stick/one" });
    for (const branch of [undefined, "main", "refs/heads/main"]) expect(withinJob("write_file", { ...at, path: "a.md", branch }, working).branch).toBe("stick/one");
    expect(withinJob("create_pull_request", { ...at, head: "main" }, working).head).toBe("stick/one");
    no("create_pull_request", {}, jobIn("o/site", { branch: "stick/one", pr: 4 }));
    // What GitHub runs by itself.
    for (const path of [".github/workflows/deploy.yml", "/.github/x", "./.GitHub/workflows/a.yml", ".//.github/a"]) no("write_file", { path }, working);
    expect(withinJob("write_file", { ...at, path: "docs/.github.md" }, working).path).toBe("docs/.github.md");
    // Only its own pull request, and after it is handed in nothing but that.
    no("merge_pull_request", { pull_number: "5" }, jobIn("o/site", { branch: "stick/one", pr: 4, done: true }));
    expect(withinJob("merge_pull_request", { ...at, pull_number: "4" }, jobIn("o/site", { branch: "stick/one", pr: 4, done: true }))).toMatchObject({ pull_number: "4" });
    no("write_file", { path: "a.md" }, jobIn("o/site", { branch: "stick/one", pr: 4, done: true }));
  });

  it("opens a draft, or an ordinary pull request where the plan has no drafts", async () => {
    const seen: unknown[] = [];
    const fetcher: Fetch = async (url, init) => {
      const token = url.endsWith("/access_tokens");
      if (!token) seen.push(JSON.parse(init?.body ?? "{}"));
      const refused = !token && seen.length === 1;
      const body = token ? TOKEN["POST /app/installations/77/access_tokens"].body : refused ? { message: "Draft pull requests are not supported in this repository." } : { number: 4 };
      return { ok: !refused, status: refused ? 422 : 200, json: async () => body, text: async () => JSON.stringify(body) };
    };
    const deps = { query: installsQuery("77").query, fetcher, tokens: new InstallationTokens(config, fetcher), installHint: "" };
    expect(await runGithubTool(deps, "s", "create_pull_request", { owner: "o", repo: "site", title: "Fix", base: "main" }, jobIn("o/site", { branch: "stick/one" }))).toEqual({ number: 4 });
    expect(seen).toEqual([expect.objectContaining({ head: "stick/one", draft: true }), expect.objectContaining({ head: "stick/one", draft: false })]);
  });

  it("merges the draft as it stands: ready first, then pinned to the commit it looked at", async () => {
    const pull = (more: object) => ({ body: { node_id: "PR_1", draft: true, head: { sha: "abc", ref: "stick/one" }, ...more } });
    const routes = { ...TOKEN, "GET /repos/o/site/pulls/4": pull({}), "POST /graphql": { body: { data: {} } }, "PUT /repos/o/site/pulls/4/merge": { body: { merged: true } } };
    const run = async (r: Parameters<typeof fakeGithub>[0]) => {
      const gh = fakeGithub(r);
      const deps = { query: installsQuery("77").query, fetcher: gh.fetcher, tokens: new InstallationTokens(config, gh.fetcher), installHint: "" };
      const answer = await runGithubTool(deps, "s", "merge_pull_request", { owner: "o", repo: "site", pull_number: "4" }, jobIn("o/site", { branch: "stick/one", pr: 4, done: true })).catch((e: Error) => e.message);
      return { answer, writes: gh.seen.slice(1).filter((c) => c.method !== "GET") };
    };
    const { answer, writes } = await run(routes);
    expect(answer).toEqual({ merged: true });
    expect(writes.map((w) => w.url)).toEqual(["https://api.github.com/graphql", "https://api.github.com/repos/o/site/pulls/4/merge"]);
    expect(JSON.parse(writes[1]!.body!)).toEqual({ sha: "abc" });
    const refused = await run({ ...routes, "POST /graphql": { body: { errors: [{ message: "no" }] } } });
    expect(refused.answer).toMatch(/Nothing was done/);
    expect(refused.writes).toHaveLength(1);
    expect((await run({ ...routes, "GET /repos/o/site/pulls/4": pull({ head: { sha: "abc", ref: "other" } }) })).writes).toHaveLength(0);
  });

  it("tells the Stick to ask for GitHub to be connected, or that it is not set up", async () => {
    const gh = fakeGithub({});
    const tokens = new InstallationTokens(config, gh.fetcher);
    await expect(runGithubTool({ query: installsQuery().query, fetcher: gh.fetcher, tokens, installHint: "Connect GitHub." }, "s", "list_repos", {})).rejects.toThrow(/not connected for this company. Connect GitHub./);
    await expect(runGithubTool({ query: installsQuery("77").query, fetcher: gh.fetcher, tokens: undefined, installHint: "" }, "s", "list_repos", {})).rejects.toThrow(/not set up/);
  });

  it("lists folders and repos in short form", () => {
    expect(shapeReply("read_file", [{ name: "a", path: "a", type: "file", sha: "x", url: "u" }])).toEqual([{ name: "a", path: "a", type: "file" }]);
    expect(shapeReply("list_repos", { repositories: [{ full_name: "o/r", private: true, description: null, id: 1 }] })).toEqual([{ full_name: "o/r", private: true, description: null }]);
  });

  it("GitHub tools: on only with the plugin approved and the App configured; writes ask the owner", () => {
    expect(hiddenStickTools(new Set(["github"]), { configured: false })).toEqual(expect.arrayContaining(GITHUB_TOOL_NAMES));
    expect(hiddenStickTools(new Set(), { configured: true })).toEqual(expect.arrayContaining(GITHUB_TOOL_NAMES));
    expect(hiddenStickTools(new Set(["github"]), { configured: true })).not.toContain("github_read_file");
    const r = stickToolRequest("github_read_file", { owner: "o", repo: "r", stick_id: "other" }, { stickId: "s", threadId: "t" }, new Set(["github"]));
    expect(r).toEqual({ plugin: "github", method: "POST", path: "/internal/github/read_file", body: { owner: "o", repo: "r" } });
    for (const n of ["github_create_issue", "github_comment_on_issue", "github_merge_pull_request"]) expect(toolRequiresApproval(n, false), n).toBe(true);
    // The person's Start covers these (withinJob).
    for (const n of ["github_read_file", "github_list_repos", "github_start_code_job", "github_finish_code_job", "github_create_branch", "github_write_file", "github_create_pull_request"]) expect(toolRequiresApproval(n, false), n).toBe(false);
  });
});

describe("the app's GitHub row", () => {
  it("status for the app's GitHub row: off without the App, then connected per company", async () => {
    const q = async (text: string, values: unknown[] = []) => (text.startsWith("SELECT account") && values[0] === "org_A" ? [{ account: "CompanyA" }] : []);
    expect(await githubStatus(q, "org_A", false)).toEqual({ configured: false, connected: false, account: null, accounts: [] });
    expect(await githubStatus(q, "org_A", true)).toEqual({ configured: true, connected: true, account: "CompanyA", accounts: ["CompanyA"] });
    expect(await githubStatus(q, "org_B", true)).toEqual({ configured: true, connected: false, account: null, accounts: [] });
  });
});
