import { generateKeyPairSync, createVerify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { toolRequiresApproval } from "../../../packages/core/src/runs/action-approval.ts";
import {
  appJwt,
  attachedForMember,
  githubCall,
  GithubError,
  githubStatus,
  InstallationTokens,
  installLink,
  runGithubTool,
  saveInstallation,
  shapeReply,
  signState,
  verifyState,
  type Fetch,
} from "./github-app.js";
import { GITHUB_TOOL_NAMES, hiddenStickTools, stickToolRequest } from "./stick-tools.js";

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

function installsQuery(installation?: string, boundTo: Record<string, string> = {}, attached: string[] = []) {
  const writes: unknown[][] = [];
  const query = async (text: string, values: unknown[] = []) => {
    if (text.startsWith("CREATE TABLE") || text.startsWith("ALTER TABLE")) return [];
    if (text.includes("information_schema.key_column_usage")) return [{ n: 2 }];
    if (text.startsWith("SELECT repo FROM sticks_github_attached")) return attached.map((repo) => ({ repo }));
    if (text.startsWith("INSERT INTO sticks_github_attached")) {
      attached.push(String(values[1]));
      return [];
    }
    if (text.startsWith("DELETE FROM sticks_github_attached")) {
      attached.splice(attached.indexOf(String(values[1])), 1);
      return [];
    }
    if (text.startsWith("SELECT org_id FROM sticks_github_installs")) {
      const owner = boundTo[String(values[0])];
      return owner && owner !== values[1] ? [{ org_id: owner }] : [];
    }
    if (text.startsWith("INSERT INTO sticks_github_installs")) {
      writes.push(values);
      return [];
    }
    if (text.includes("FROM bots b")) return installation ? [{ id: installation, account: "CompanyA" }] : [];
    throw new Error(`unexpected: ${text}`);
  };
  return { query, writes };
}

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
    const state = signState("org_1", "secret", now);
    expect(verifyState(state, "secret", now)).toBe("org_1");
    expect(verifyState(state, "other", now)).toBeUndefined();
    expect(verifyState(state.replace(/^[^.]+/, Buffer.from("org_2").toString("base64url")), "secret", now)).toBeUndefined();
    expect(verifyState(state, "secret", now + 2 * 3600_000)).toBeUndefined();
    expect(installLink(config, "org_1", "secret")).toMatch(/^https:\/\/github\.com\/apps\/sticks\/installations\/new\?state=/);
  });

  // The installer's own list: user A manages installation 77 only.
  const userA = {
    "POST https://github.com/login/oauth/access_token": { body: { access_token: "ghu_A" } },
    "GET /user/installations?per_page=100&page=1": { body: { installations: [{ id: 77, account: { login: "CompanyA" } }] } },
  };

  it("saves an installation the installing user can manage, with their OAuth code", async () => {
    const db = installsQuery();
    const gh = fakeGithub(userA);
    expect(await saveInstallation(db.query, gh.fetcher, config, "org_A", "77", "code1")).toEqual(["CompanyA"]);
    expect(db.writes[0]).toEqual(["org_A", "77", "CompanyA"]);
    expect(gh.seen[0]?.body).toContain('"client_secret":"cs"');
    expect(gh.seen[1]?.headers?.authorization).toBe("Bearer ghu_A");
  });

  it("cross-tenant: an admin of company A cannot bind company B's installation by changing the id", async () => {
    const db = installsQuery();
    const gh = fakeGithub(userA);
    // 78 is company B's installation of the same App: real, but not in user A's list.
    await expect(saveInstallation(db.query, gh.fetcher, config, "org_A", "78", "code1")).rejects.toThrow(/not one you can manage/);
    expect(db.writes).toHaveLength(0);
  });

  it("cross-tenant: an installation already bound to another company is refused, even for a user who can manage it", async () => {
    const db = installsQuery(undefined, { "77": "org_B" });
    await expect(saveInstallation(db.query, fakeGithub(userA).fetcher, config, "org_A", "77", "code1")).rejects.toThrow(/another company/);
    expect(db.writes).toHaveLength(0);
    // The same company connecting again is fine.
    const again = installsQuery(undefined, { "77": "org_A" });
    await saveInstallation(again.query, fakeGithub(userA).fetcher, config, "org_A", "77", "code2");
    expect(again.writes).toHaveLength(1);
  });

  // Ray 2026-12-14: he connected RokctAI first, then sticksplatform; only the second showed.
  it("one company holds several GitHub accounts, and an install GitHub sent no id for is still saved", async () => {
    const two = {
      ...userA,
      "GET /user/installations?per_page=100&page=1": {
        body: { installations: [{ id: 77, account: { login: "CompanyA" } }, { id: 79, account: { login: "CompanyA-labs" } }] },
      },
    };
    const db = installsQuery(undefined, { "80": "org_B" });
    expect(await saveInstallation(db.query, fakeGithub(two).fetcher, config, "org_A", "79", "code1")).toEqual(["CompanyA", "CompanyA-labs"]);
    expect(db.writes).toEqual([["org_A", "77", "CompanyA"], ["org_A", "79", "CompanyA-labs"]]);
    const none = installsQuery();
    expect(await saveInstallation(none.query, fakeGithub(two).fetcher, config, "org_A", "", "code1", "update")).toHaveLength(2);
  });

  it("an install waiting for an org owner's approval says so and saves nothing", async () => {
    const db = installsQuery(undefined, { "77": "org_B" });
    await expect(saveInstallation(db.query, fakeGithub(userA).fetcher, config, "org_A", "", "code1", "request")).rejects.toThrow(/owner/);
    expect(db.writes).toHaveLength(0);
  });

  it("no code, a refused code or a malformed id saves nothing", async () => {
    const db = installsQuery();
    await expect(saveInstallation(db.query, fakeGithub(userA).fetcher, config, "org_A", "77", "")).rejects.toThrow(/sign-in code/);
    await expect(saveInstallation(db.query, fakeGithub({}).fetcher, config, "org_A", "77", "bad")).rejects.toThrow(/did not accept/);
    await expect(saveInstallation(db.query, fakeGithub(userA).fetcher, config, "org_A", "7; DROP", "code1")).rejects.toThrow(/installation_id/);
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
    const db = installsQuery("77", {}, ["rokctai/research"]);
    const gh = fakeGithub({
      "POST /app/installations/77/access_tokens": { body: { token: "ghs_1", expires_at: "2099-01-01T00:00:00Z" } },
      "GET /repos/RokctAI/research/contents/market.md": { body: { encoding: "base64", path: "market.md", sha: "abc", size: 5, content: Buffer.from("# Mkt").toString("base64") } },
    });
    const tokens = new InstallationTokens(config, gh.fetcher);
    const out = await runGithubTool({ query: db.query, fetcher: gh.fetcher, tokens, installHint: "" }, "stick_1", "read_file", { owner: "RokctAI", repo: "research", path: "market.md" });
    expect(out).toEqual({ path: "market.md", sha: "abc", size: 5, text: "# Mkt" });
    expect(gh.seen[1]?.headers?.authorization).toBe("Bearer ghs_1");
  });

  it("works only on repos the Stick attached, like a Claude thread (Ray 2026-12-07)", async () => {
    const db = installsQuery("77", {}, []);
    const gh = fakeGithub({
      "POST /app/installations/77/access_tokens": { body: { token: "ghs_1", expires_at: "2099-01-01T00:00:00Z" } },
      "GET /installation/repositories?per_page=100": { body: { repositories: [{ full_name: "RokctAI/PlatformStack", private: true, description: null }, { full_name: "RokctAI/research", private: true, description: null }] } },
      "GET /repos/RokctAI/PlatformStack": { body: { full_name: "RokctAI/PlatformStack" } },
      "GET /repos/RokctAI/PlatformStack/contents/README.md": { body: { encoding: "base64", path: "README.md", sha: "s", size: 2, content: Buffer.from("hi").toString("base64") } },
    });
    const deps = { query: db.query, fetcher: gh.fetcher, tokens: new InstallationTokens(config, gh.fetcher), installHint: "" };
    const read = () => runGithubTool(deps, "s", "read_file", { owner: "RokctAI", repo: "PlatformStack", path: "README.md" });
    await expect(read()).rejects.toThrow(/not attached to you. Attach it first/);
    expect(await runGithubTool(deps, "s", "attach_repo", { owner: "RokctAI", repo: "PlatformStack" })).toEqual({ attached: "RokctAI/PlatformStack", note: "Added RokctAI/PlatformStack to this chat" });
    expect(await read()).toMatchObject({ text: "hi" });
    expect(await runGithubTool(deps, "s", "list_repos", {})).toEqual([
      { full_name: "RokctAI/PlatformStack", private: true, description: null, attached: true },
      { full_name: "RokctAI/research", private: true, description: null, attached: false },
    ]);
    // A repo the company did not give the App can't be attached.
    await expect(runGithubTool(deps, "s", "attach_repo", { owner: "other", repo: "x" })).rejects.toThrow(/may not be one the company gave/);
    await runGithubTool(deps, "s", "detach_repo", { owner: "RokctAI", repo: "PlatformStack" });
    await expect(read()).rejects.toThrow(/not attached/);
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
    for (const n of ["github_write_file", "github_create_issue", "github_comment_on_issue", "github_create_pull_request", "github_merge_pull_request"]) expect(toolRequiresApproval(n, false), n).toBe(true);
    for (const n of ["github_read_file", "github_list_repos", "github_attach_repo", "github_detach_repo"]) expect(toolRequiresApproval(n, false), n).toBe(false);
  });
});

describe("attached repos for the chat", () => {
  it("lists a Stick's repos for a member of its company, with GitHub's own name", async () => {
    const seen: unknown[][] = [];
    const query = async (text: string, values: unknown[] = []) => {
      if (text.startsWith("CREATE TABLE")) return [];
      seen.push(values);
      return [{ repo: "RokctAI/PlatformStack", attached_at: new Date("2026-12-07T10:00:00Z") }];
    };
    expect(await attachedForMember(query, "tok", "stick_1", new Date("2026-12-07T12:00:00Z"))).toEqual([{ repo: "RokctAI/PlatformStack", attached_at: "2026-12-07T10:00:00.000Z" }]);
    expect(seen[0]?.[0]).toBe("tok");
    expect(seen[0]?.[2]).toBe("stick_1");
  });

  it("status for the app's GitHub row: off without the App, then connected per company", async () => {
    const q = async (text: string, values: unknown[] = []) => (text.startsWith("SELECT account") && values[0] === "org_A" ? [{ account: "CompanyA" }] : []);
    expect(await githubStatus(q, "org_A", false)).toEqual({ configured: false, connected: false, account: null, accounts: [] });
    expect(await githubStatus(q, "org_A", true)).toEqual({ configured: true, connected: true, account: "CompanyA", accounts: ["CompanyA"] });
    expect(await githubStatus(q, "org_B", true)).toEqual({ configured: true, connected: false, account: null, accounts: [] });
  });
});
