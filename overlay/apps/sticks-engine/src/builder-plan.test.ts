import { describe, expect, it } from "vitest";
import { featureDone, MAX_HELPERS, nextToStart, planTeam, productRepos, repoOf, splitFeature } from "./builder-plan.js";

const composer = {
  sdks: [
    { name: "agent_sdk", enabled: true, git: "https://github.com/RokctAI/agent", path: "../agent/agent/dart", home_sdk: true },
    { name: "base_sdk", enabled: true, git: "https://github.com/RokctAI/core", path: "../core/base/dart" },
    { name: "auth_sdk", enabled: true, git: "https://github.com/RokctAI/core", path: "../core/auth/dart" },
    { name: "old_sdk", enabled: false, git: "https://github.com/RokctAI/old", path: "../old/dart" },
  ],
};

describe("builder lead plan (Ray 2026-12-06)", () => {
  it("reads the repos a product is composed of from the shell's composer.json", () => {
    const repos = productRepos("RokctAI/sticks", composer);
    expect(repos.map((r) => r.repo)).toEqual(["RokctAI/sticks", "RokctAI/agent", "RokctAI/core"]);
    expect(repos[2]).toMatchObject({ sdks: ["base_sdk", "auth_sdk"], dirs: ["base/dart", "auth/dart"] });
    expect(repos[1]?.home).toBe(true);
    expect(repoOf("https://github.com/RokctAI/agent.git")).toBe("RokctAI/agent");
    expect(() => productRepos("RokctAI/sticks", {})).toThrow("no sdks");
  });

  it("splits a feature: SDK repos first, shell after, all to develop; refuses outside repos", () => {
    const product = productRepos("RokctAI/sticks", composer);
    const tasks = splitFeature(product, ["RokctAI/sticks", "RokctAI/core", "RokctAI/agent"]);
    expect(tasks.map((t) => [t.repo, t.order])).toEqual([["RokctAI/core", 0], ["RokctAI/agent", 0], ["RokctAI/sticks", 1]]);
    expect(tasks.every((t) => t.base === "develop")).toBe(true);
    expect(tasks[2]?.dependsOn).toEqual(["RokctAI/core", "RokctAI/agent"]);
    expect(() => splitFeature(product, ["RokctAI/old"])).toThrow("not part of this product");
  });

  it("starts at most 3 helpers, waits for SDK merges, and is Done only when every PR merged", () => {
    const product = productRepos("RokctAI/sticks", composer);
    const tasks = splitFeature(product, ["RokctAI/sticks", "RokctAI/core", "RokctAI/agent"]);
    expect(nextToStart(tasks, new Set(), new Set()).map((t) => t.repo)).toEqual(["RokctAI/core", "RokctAI/agent"]);
    expect(nextToStart(tasks, new Set(["RokctAI/core"]), new Set(["RokctAI/agent"]))).toEqual([]);
    expect(nextToStart(tasks, new Set(["RokctAI/core", "RokctAI/agent"]), new Set()).map((t) => t.repo)).toEqual(["RokctAI/sticks"]);
    expect(nextToStart(tasks, new Set(), new Set(["a", "b", "c"]))).toEqual([]);
    expect(MAX_HELPERS).toBe(3);
    expect(featureDone(tasks, new Set(["RokctAI/core", "RokctAI/agent"]))).toBe(false);
    expect(featureDone(tasks, new Set(["RokctAI/core", "RokctAI/agent", "RokctAI/sticks"]))).toBe(true);
  });
});

describe("lean dev team under the hiring rule (#215, Ray 2026-12-10)", () => {
  const product = productRepos("RokctAI/sticks", composer);
  const tasks = splitFeature(product, ["RokctAI/sticks", "RokctAI/core", "RokctAI/agent"]);

  it("asks the chief of staff for helpers only for startable work, on the cheapest model", () => {
    const plan = planTeam(tasks, new Set(), [], "WhatsApp");
    expect(plan.assign).toEqual([]);
    expect(plan.hire.map((h) => h.repo)).toEqual(["RokctAI/core", "RokctAI/agent"]);
    expect(plan.hire.every((h) => h.to === "chief_of_staff" && h.modelFamily === "haiku")).toBe(true);
  });

  it("reuses idle helpers before hiring, releases on merge, never goes past 3", () => {
    const plan = planTeam(tasks, new Set(["RokctAI/core"]), [{ id: "h1", repo: "RokctAI/core" }, { id: "h2" }], "WhatsApp");
    expect(plan.release).toEqual(["h1"]);
    expect(plan.assign).toEqual([{ helper: "h2", repo: "RokctAI/agent" }]);
    expect(plan.hire).toEqual([]);
    const full = planTeam(tasks, new Set(), [{ id: "a", repo: "x" }, { id: "b", repo: "y" }, { id: "c", repo: "z" }], "f");
    expect(full.hire).toEqual([]);
  });

  it("releases idle helpers when nothing can start", () => {
    const plan = planTeam(tasks, new Set(["RokctAI/core"]), [{ id: "h1" }, { id: "h2", repo: "RokctAI/agent" }], "f");
    expect(plan.release).toEqual(["h1"]);
    expect(plan.hire).toEqual([]);
  });
});
