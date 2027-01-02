import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InstallationTokens, type JobPass, resetInstallsTableCheck, runGithubTool } from "./github-app.js";
import { starterFiles } from "./site-starter.js";
import { SITE_STARTERS } from "./site-starters.generated.js";

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const SHA = "a".repeat(40);
const SITE = { owner: "o", repo: "site", name: "Borehole \"Weekly\"", tagline: "Water for people with their own borehole" };
const job = (more: Partial<JobPass> = {}): JobPass => ({ repo: "o/site", change: "draft", branch: "stick/site", pr: null, done: false, ...more });

/** GitHub as far as this tool goes: what stands on the branch, and what was asked to change. */
function github(there: string[], statuses: unknown[] = []) {
  const changed: Array<{ call: string; body: Record<string, unknown> }> = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const path = String(url).slice("https://api.github.com".length);
    const method = init?.method ?? "GET";
    const say = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (path.endsWith("/access_tokens")) return say({ token: "ghs_1", expires_at: "2099-01-01T00:00:00Z" });
    if (method !== "GET") changed.push({ call: `${method} ${path}`, body: JSON.parse(String(init!.body)) as Record<string, unknown> });
    if (path === "/repos/o/site/git/ref/heads/stick/site") return say({ object: { sha: SHA } });
    if (path === `/repos/o/site/git/trees/${SHA}?recursive=1`) return say({ sha: "tree0", tree: there.map((p) => ({ path: p, type: "blob" })) });
    if (path === "/repos/o/site/git/trees") return say({ sha: "tree1" }, 201);
    if (path === "/repos/o/site/git/commits") return say({ sha: "commit1" }, 201);
    if (path === "/repos/o/site/git/refs/heads/stick/site") return say({});
    if (path.includes("/check-runs")) return say({ check_runs: [{ name: "build", status: "completed", conclusion: "success" }] });
    if (path.includes("/status?")) return say({ statuses });
    return say({ message: "Not Found" }, 404);
  }) as never;
  const query = (async (text: string) => (text.includes("key_column_usage") ? [{ n: 2 }] : text.startsWith("SELECT g.") ? [{ id: "77", account: "o" }] : [])) as never;
  const run = (args: Record<string, unknown>, pass: JobPass | undefined = job(), op = "add_starter_site") => {
    resetInstallsTableCheck();
    return runGithubTool({ query, fetcher, tokens: new InstallationTokens({ appId: "1", privateKey: key, slug: "sticks", clientId: "c", clientSecret: "made-up" }, fetcher), installHint: "" }, "s", op, args, pass);
  };
  return { changed, run };
}

describe("a ready website in a new repository", () => {
  it("goes on the job's branch in one commit, with the business's own words in it", async () => {
    const gh = github(["README.md", "LICENSE"]);
    const answer = (await gh.run({ ...SITE, branch: "main" })) as { written: boolean; files: string[]; next: string };
    expect(answer).toMatchObject({ written: true, commit: "commit1" });
    expect(answer.next).toContain("AGENTS.md");
    expect(gh.changed.map((c) => c.call)).toEqual(["POST /repos/o/site/git/trees", "POST /repos/o/site/git/commits", "PATCH /repos/o/site/git/refs/heads/stick/site"]);
    const tree = gh.changed[0]!.body.tree as Array<{ path: string; content: string }>;
    expect(gh.changed[0]!.body.base_tree).toBe("tree0");
    expect(tree.map((f) => f.path)).toEqual(answer.files);
    expect(JSON.parse(tree.find((f) => f.path === "content/site.json")!.content)).toMatchObject({ name: 'Borehole "Weekly"', tagline: SITE.tagline, language: "en-ZA" });
    expect(gh.changed[1]!.body.parents).toEqual([SHA]);
    expect(gh.changed[2]!.body).toEqual({ sha: "commit1", force: false });
  });

  it("never writes over a site that is there already", async () => {
    const gh = github(["README.md", "index.html"]);
    await expect(gh.run(SITE)).rejects.toThrow(/already something.*index\.html.*Nothing was done/);
    expect(gh.changed).toEqual([]);
  });

  it("works only inside a started job that may draft, and on its own repository and branch", async () => {
    const gh = github([]);
    for (const pass of [job({ change: "look" }), job({ branch: null }), job({ done: true }), job({ repo: "o/other" })]) await expect(gh.run(SITE, pass)).rejects.toThrow(/Nothing was done/);
    expect(gh.changed).toEqual([]);
  });

  it("asks for a name and a line that fit", () => {
    for (const wrong of [{ name: "" }, { tagline: "x".repeat(141) }, { language: "English" }]) expect(() => starterFiles({ ...SITE, ...wrong })).toThrow(/Nothing was done/);
    expect(JSON.parse(starterFiles({ ...SITE, language: "af" })["content/site.json"]!).language).toBe("af");
  });

  it("holds nothing that runs by itself on GitHub, and no made-up story", () => {
    const paths = Object.keys(SITE_STARTERS.news!);
    expect(paths).toEqual(expect.arrayContaining(["package.json", "package-lock.json", "AGENTS.md", "content/site.json"]));
    expect(paths.filter((p) => p.startsWith(".github") || p.startsWith("content/posts/"))).toEqual([]);
  });

  it("the checks also say what the website's host made of it", async () => {
    const gh = github([], [{ context: "Vercel", state: "failure", description: "Deployment has failed", target_url: "https://vercel.com/x" }, { context: "Other", state: "pending" }]);
    expect(await gh.run({ owner: "o", repo: "site", ref: "stick/site" }, job(), "get_checks")).toEqual([
      expect.objectContaining({ name: "build", conclusion: "success" }),
      { name: "Vercel", status: "completed", conclusion: "failure", details_url: "https://vercel.com/x", summary: "Deployment has failed" },
      expect.objectContaining({ name: "Other", status: "in_progress", conclusion: null }),
    ]);
  });
});
