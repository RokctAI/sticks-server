import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";

import { type Fetch, type GithubDeps, InstallationTokens, runGithubTool } from "./github-app.js";
import { type Lent, lentGithub } from "./github-lent.js";

// GitHub that one business connected, used in another business of the same owner. All names are made up.
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const OWNER = "globex/ray@platform.test";
const LENT: Lent = { installations: [{ id: "5", account: "acme" }], repos: ["acme/site"] };

describe("the tools with lent repositories", () => {
  let own: { id: string; account: string }[];
  let lent: Lent[];
  let calls: { url: string; auth: string; body: unknown }[];
  const fetcher: Fetch = async (url, init) => {
    calls.push({ url, auth: init?.headers?.authorization ?? "", body: init?.body ? JSON.parse(init.body) : undefined });
    const say = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
    const token = /installations\/(\d+)\/access_tokens$/.exec(url);
    if (token) {
      const only = (init?.body ? (JSON.parse(init.body) as { repositories: string[] }).repositories : ["*"]).join();
      return only === "gone" ? say(422, { message: "not there" }) : say(201, { token: `t${token[1]}-${only}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (url.includes("/installation/repositories")) {
      const at = init?.headers?.authorization?.includes("t5-") ? ["acme/site", "acme/secret"] : ["globex/shop"];
      return say(200, { repositories: at.map((full_name) => ({ full_name })) });
    }
    if (url.includes("/contents/")) return say(200, { type: "file", path: "big.txt", sha: "a".repeat(40), size: 2_000_000, encoding: "none", content: "" });
    if (url.includes("/git/blobs/")) return say(200, { encoding: "base64", content: Buffer.from("hello").toString("base64") });
    return say(200, { number: 1, full_name: url.split("/repos/")[1] });
  };
  const deps = (): GithubDeps => ({
    query: async () => own,
    fetcher,
    tokens: new InstallationTokens({ appId: "1", privateKey: KEY, slug: "s", clientId: "c", clientSecret: "x" }, fetcher),
    installHint: "",
    lent: async (_stick, userId) => (userId === OWNER ? lent : []),
  });
  const list = (user?: string) => runGithubTool(deps(), "stick", "list_repos", {}, undefined, user).then((l) => (l as { full_name: string }[]).map((r) => r.full_name));
  const read = (owner: string, repo: string, user?: string) =>
    runGithubTool(deps(), "stick", "get_repo", { owner, repo }, { repo: `${owner}/${repo}`, change: "look", branch: null, pr: null, done: false }, user);
  beforeEach(() => {
    own = [{ id: "7", account: "globex" }];
    lent = [LENT];
    calls = [];
  });

  it("lists the business's own and, for the owner alone, only what they picked of the other", async () => {
    expect(await list(OWNER)).toEqual(["globex/shop", "acme/site"]);
    expect(await list("globex/sue@globex.test")).toEqual(["globex/shop"]);
    expect(await list()).toEqual(["globex/shop"]);
  });

  it("opens a lent repository with a token that GitHub keeps to that one", async () => {
    await read("acme", "site", OWNER);
    expect(calls[0]).toMatchObject({ url: expect.stringContaining("/installations/5/"), body: { repositories: ["site"] } });
    expect(calls[1]!.auth).toBe("Bearer t5-site");
  });

  it("reads the rest of a large file with that same token", async () => {
    await runGithubTool(deps(), "stick", "read_file", { owner: "acme", repo: "site", path: "big.txt" }, { repo: "acme/site", change: "look", branch: null, pr: null, done: false }, OWNER);
    expect(calls.filter((c) => c.url.includes("/repos/")).map((c) => c.auth)).toEqual(["Bearer t5-site", "Bearer t5-site"]);
  });

  it("never opens one that wasn't picked, or any for somebody else, with the other business's connection", async () => {
    await read("acme", "secret", OWNER);
    await read("acme", "site", "globex/sue@globex.test");
    await read("acme", "site");
    lent = []; // sold, taken off or switched off: from the next call on
    await read("acme", "site", OWNER);
    expect(calls.some((c) => c.url.includes("/installations/5/") || c.auth.includes("t5-"))).toBe(false);
    own = [];
    for (const user of [OWNER, undefined]) await expect(read("acme", "site", user)).rejects.toThrow("GitHub is not connected");
    lent = [LENT];
    await expect(read("acme", "secret", OWNER)).rejects.toMatchObject({ status: 404 });
    expect(await list(OWNER)).toEqual(["acme/site"]);
  });

  it("a repository that left GitHub is refused in plain words", async () => {
    lent = [{ ...LENT, repos: ["acme/gone"] }];
    await expect(read("acme", "gone", OWNER)).rejects.toMatchObject({ status: 404 });
  });
});

describe("what Pulsar says is lent", () => {
  const asked: unknown[][] = [];
  const query = async (text: string, values: unknown[] = []) => {
    if (!text.includes("JOIN sticks_github_installs")) return [];
    asked.push(values);
    return [{ id: "5", account: "acme" }];
  };
  const from = (answer: unknown) => lentGithub(query, "stick", async (cmd, payload) => {
    expect([cmd, payload]).toEqual(["api.shared_apps.lent", { app: "github" }]);
    if (answer instanceof Error) throw answer;
    return answer;
  });

  it("is used as it stands", async () => {
    expect(await from({ lent: [{ home: "sticks-platforms", repos: ["acme/site"] }] })).toEqual([LENT]);
    expect(asked).toEqual([["sticks-platforms", "sticks-platforms", "stick"]]);
  });

  it("any doubt is nothing: no answer, a refusal, an older Pulsar, no repository or no name", async () => {
    for (const answer of [undefined, null, {}, { lent: "all" }, { error: "no" }, new Error("403"), { lent: [{ home: "acme", repos: [] }] }, { lent: [{ home: "", repos: ["a/b"] }] }, { lent: [{ repos: ["a/b"] }] }, { lent: [{ home: "acme", repos: ["a/../b", "*", 5] }] }]) {
      expect(await from(answer)).toEqual([]);
    }
    expect(await lentGithub(query, "stick", undefined)).toEqual([]);
  });
});
