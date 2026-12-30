import { describe, expect, it } from "vitest";
import { GITHUB_OPS, githubCall, shapeReply } from "./github-app.js";

// Coding jobs (Ray 2026-12-11): a Stick codes with its tools only (no IDE, no builds on its computer):
// branch, write files, open a PR, read CI, fix.
describe("GitHub tools for coding jobs", () => {
  const r = { owner: "RokctAI", repo: "sticks" };

  it("has the four coding tools", () => {
    expect(GITHUB_OPS).toEqual(expect.arrayContaining(["get_branch", "create_branch", "list_files", "get_checks"]));
  });

  it("maps them to GitHub calls, checking branch names and shas", () => {
    expect(githubCall("get_branch", { ...r, branch: "develop" })).toEqual({ method: "GET", path: "/repos/RokctAI/sticks/branches/develop" });
    const sha = "a".repeat(40);
    expect(githubCall("create_branch", { ...r, branch: "stick/fix-login", sha })).toEqual({
      method: "POST",
      path: "/repos/RokctAI/sticks/git/refs",
      body: { ref: "refs/heads/stick/fix-login", sha },
    });
    expect(() => githubCall("create_branch", { ...r, branch: "a..b", sha })).toThrow("branch");
    expect(() => githubCall("create_branch", { ...r, branch: "x", sha: "nope" })).toThrow("sha");
    expect(githubCall("list_files", { ...r, ref: "main" }).path).toBe("/repos/RokctAI/sticks/git/trees/main?recursive=1");
    expect(githubCall("get_checks", { ...r, ref: "stick/fix-login" }).path).toBe("/repos/RokctAI/sticks/commits/stick%2Ffix-login/check-runs?per_page=50");
  });

  it("a big repo is listed folder by folder, so no list is cut off halfway", () => {
    const paths = [...Array.from({ length: 900 }, (_, i) => `docs/notes/a-note-with-a-long-name-${i}.md`), ...Array.from({ length: 40 }, (_, i) => `RnD/sachets/spec-${i}.md`), "README.md"];
    const tree = { tree: paths.map((path) => ({ path, type: "blob" })), truncated: false };
    const all = shapeReply("list_files", tree) as Record<string, unknown>;
    expect(all).toMatchObject({ total: 941, folders: { docs: 900, RnD: 40 }, files: ["README.md"] });
    expect(all.next).toMatch(/path set to a folder/);
    for (const path of ["RnD", "/RnD/", "./RnD"]) expect((shapeReply("list_files", tree, { path }) as { files: string[] }).files).toHaveLength(40);
    expect(shapeReply("list_files", tree, { path: "docs" })).toMatchObject({ total: 900, folders: { "docs/notes": 900 } });
    // A folder is not the start of another one's name.
    expect(shapeReply("list_files", tree, { path: "Rn" })).toMatchObject({ files: [], note: expect.stringContaining("no folder Rn") });
    const flat = shapeReply("list_files", { tree: Array.from({ length: 5000 }, (_, i) => ({ path: `file-number-${i}`, type: "blob" })) }) as { files: string[]; left_out: number };
    expect(flat.files.length + flat.left_out).toBe(5000);
    for (const answer of [all, flat]) expect(JSON.stringify(answer).length).toBeLessThan(12_000);
  });

  it("issues and pull requests come without GitHub's links, so thirty of them fit in one answer", () => {
    const raw = (n: number) => ({ number: n, title: `Issue ${n}`, state: "open", user: { login: "thandi", avatar_url: "u".repeat(200) }, labels: [{ name: "bug", url: "u" }], comments: 2, body: "Words ".repeat(300), created_at: "2026-12-01T00:00:00Z", events_url: "u".repeat(500) });
    const list = shapeReply("list_issues", Array.from({ length: 30 }, (_, i) => raw(i))) as Array<Record<string, unknown>>;
    expect(list[4]).toMatchObject({ number: 4, title: "Issue 4", by: "thandi", labels: ["bug"], comments: 2, body_goes_on: true });
    expect(JSON.stringify(list).length).toBeLessThan(12_000);
    expect(shapeReply("get_pull_request", { number: 7, state: "closed", merged: true, head: { ref: "stick/x", sha: "s" }, base: { ref: "main" }, html_url: "h", body: "Why" })).toEqual({ number: 7, state: "merged", head: "stick/x", head_sha: "s", base: "main", html_url: "h", body: "Why" });
    expect(shapeReply("get_repo", { full_name: "o/r", default_branch: "main", description: null, forks_url: "u" })).toEqual({ full_name: "o/r", default_branch: "main" });
    expect(shapeReply("write_file", { content: { path: "a.md", sha: "s2", git_url: "u" }, commit: { sha: "c1", tree: {} } })).toEqual({ written: true, path: "a.md", sha: "s2", commit: "c1" });
  });

  it("shapes replies small: sha, file paths only, short check summaries", () => {
    expect(shapeReply("get_branch", { name: "develop", commit: { sha: "s1", url: "u" }, protected: true })).toEqual({ name: "develop", sha: "s1" });
    const tree = { tree: [{ path: "lib", type: "tree" }, { path: "lib/a.dart", type: "blob" }], truncated: false };
    expect(shapeReply("list_files", tree)).toEqual({ files: ["lib/a.dart"], truncated: false });
    expect(shapeReply("list_files", { ...tree, truncated: true })).toMatchObject({ files: ["lib/a.dart"], truncated: true });
    const checks = { check_runs: [{ name: "test", status: "completed", conclusion: "failure", details_url: "d", output: { title: "1 failed", summary: "x".repeat(2000) } }] };
    const out = shapeReply("get_checks", checks) as { summary: string; conclusion: string }[];
    expect(out[0]?.conclusion).toBe("failure");
    expect(out[0]?.summary.length).toBe(800);
  });
});
