import { describe, expect, it } from "vitest";
import { GITHUB_OPS, githubCall, LIST_FILES_MAX, shapeReply } from "./github-app.js";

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

  it("shapes replies small: sha, file paths only, short check summaries", () => {
    expect(shapeReply("get_branch", { name: "develop", commit: { sha: "s1", url: "u" }, protected: true })).toEqual({ name: "develop", sha: "s1" });
    const tree = { tree: [{ path: "lib", type: "tree" }, { path: "lib/a.dart", type: "blob" }], truncated: false };
    expect(shapeReply("list_files", tree)).toEqual({ files: ["lib/a.dart"], truncated: false });
    const many = { tree: Array.from({ length: LIST_FILES_MAX + 1 }, (_, i) => ({ path: `f${i}`, type: "blob" })) };
    expect((shapeReply("list_files", many) as { truncated: boolean }).truncated).toBe(true);
    const checks = { check_runs: [{ name: "test", status: "completed", conclusion: "failure", details_url: "d", output: { title: "1 failed", summary: "x".repeat(2000) } }] };
    const out = shapeReply("get_checks", checks) as { summary: string; conclusion: string }[];
    expect(out[0]?.conclusion).toBe("failure");
    expect(out[0]?.summary.length).toBe(800);
  });
});
