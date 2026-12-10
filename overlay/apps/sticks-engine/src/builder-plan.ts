// Hub builder lead Stick (Ray 2026-12-06, RokctAI/agent#974). Sticks improve Sticks on the hub:
// - One roadmap per product, attached to its app shell repo.
// - The lead reads the shell's composer.json ("Compose tell it which other repos the project is composed of")
//   to learn which repos the product is made of, before it reads any code.
// - One lead plus at most 3 helpers at once; each helper takes one repo.
// - A feature spanning repos runs in dependency order: SDK repos first (merged to develop), then the shell,
//   each PR mergeable on its own (no stacked PRs). The feature is Done only when every repo's PR has merged.
// - Builder PRs target `develop`; only Stick-made PRs go there.

export const MAX_HELPERS = 3;
export const BUILDER_BASE_BRANCH = "develop";

export type ProductRepo = { repo: string; sdks: string[]; dirs: string[]; home: boolean; shell: boolean };

const GITHUB_REPO = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

/** owner/name from a GitHub URL, or undefined. */
export function repoOf(url: unknown): string | undefined {
  return typeof url === "string" ? GITHUB_REPO.exec(url.trim())?.[1] : undefined;
}

/**
 * The repos a product is composed of, from its shell's composer.json. Disabled SDKs are left out; SDKs
 * that live in one repo are grouped. The shell itself comes first, then the SDK repos in file order.
 */
export function productRepos(shellRepo: string, composer: unknown): ProductRepo[] {
  const sdks = (composer as { sdks?: unknown })?.sdks;
  if (!Array.isArray(sdks)) throw new Error("composer.json has no sdks list");
  const out = new Map<string, ProductRepo>();
  out.set(shellRepo, { repo: shellRepo, sdks: [], dirs: [], home: false, shell: true });
  for (const raw of sdks) {
    const s = raw as { name?: unknown; enabled?: unknown; git?: unknown; path?: unknown; home_sdk?: unknown };
    if (s.enabled === false) continue;
    const repo = repoOf(s.git);
    if (!repo || typeof s.name !== "string") continue;
    const entry = out.get(repo) ?? { repo, sdks: [], dirs: [], home: false, shell: false };
    entry.sdks.push(s.name);
    // "../agent/agent/dart" -> "agent/dart": the folder inside that repo.
    if (typeof s.path === "string") entry.dirs.push(s.path.replace(/^(\.\.\/)+[^/]+\//, ""));
    if (s.home_sdk === true) entry.home = true;
    out.set(repo, entry);
  }
  return [...out.values()];
}

export type RepoTask = { repo: string; order: number; base: string; dependsOn: string[] };

/**
 * Splits a feature over the repos it touches: SDK repos first (order 0, in parallel), the shell last
 * (order 1, after every SDK task merged). Repos not in the product are refused.
 */
export function splitFeature(product: ProductRepo[], touched: string[]): RepoTask[] {
  const byRepo = new Map(product.map((p) => [p.repo, p]));
  const unknown = touched.filter((r) => !byRepo.has(r));
  if (unknown.length) throw new Error(`not part of this product: ${unknown.join(", ")}`);
  const uniq = [...new Set(touched)];
  const sdkTasks = uniq.filter((r) => !byRepo.get(r)!.shell);
  const tasks: RepoTask[] = sdkTasks.map((repo) => ({ repo, order: 0, base: BUILDER_BASE_BRANCH, dependsOn: [] }));
  for (const repo of uniq.filter((r) => byRepo.get(r)!.shell)) {
    tasks.push({ repo, order: 1, base: BUILDER_BASE_BRANCH, dependsOn: sdkTasks });
  }
  return tasks;
}

/** Tasks that may start now: dependencies merged, not started, within the helper cap. */
export function nextToStart(tasks: RepoTask[], merged: Set<string>, running: Set<string>): RepoTask[] {
  const free = Math.max(0, MAX_HELPERS - running.size);
  return tasks
    .filter((t) => !merged.has(t.repo) && !running.has(t.repo) && t.dependsOn.every((d) => merged.has(d)))
    .slice(0, free);
}

/** A feature is Done only when every repo's PR has merged. */
export function featureDone(tasks: RepoTask[], merged: Set<string>): boolean {
  return tasks.length > 0 && tasks.every((t) => merged.has(t.repo));
}

// Hiring (sticks-server #215, Ray 2026-12-10): only the chief of staff and HR Sticks make Sticks. The lead never
// spawns helpers itself; it asks the chief of staff, who hands the hire to HR. Lean by design (Ray: "make it
// efficient, we will also depend on it"): a helper is asked for only when a task can start now and no idle helper
// is free, it works on the cheapest model family, and it is released as soon as its repo's PR has merged.

export const HELPER_ROLE = "Developer (helper)";
/** The model family a helper starts on; the lead may raise one task to "sonnet" when it is too hard. */
export const HELPER_MODEL_FAMILY = "haiku";

export type Helper = { id: string; repo?: string };
export type HireRequest = { to: "chief_of_staff"; role: string; modelFamily: string; repo: string; reason: string };
export type TeamPlan = { assign: Array<{ helper: string; repo: string }>; hire: HireRequest[]; release: string[] };

/**
 * One planning step for the lead: give startable tasks to idle helpers first, ask the chief of staff for new
 * helpers only for what is left (never past MAX_HELPERS in total), and release helpers whose repo merged.
 */
export function planTeam(tasks: RepoTask[], merged: Set<string>, helpers: Helper[], feature: string): TeamPlan {
  const release = helpers.filter((h) => h.repo !== undefined && merged.has(h.repo)).map((h) => h.id);
  const kept = helpers.filter((h) => !release.includes(h.id));
  const busy = new Set(kept.filter((h) => h.repo !== undefined).map((h) => h.repo as string));
  const ready = tasks.filter((t) => !merged.has(t.repo) && !busy.has(t.repo) && t.dependsOn.every((d) => merged.has(d)));
  const idle = kept.filter((h) => h.repo === undefined);
  const assign: TeamPlan["assign"] = [];
  for (const t of ready) {
    const h = idle.shift();
    if (!h) break;
    assign.push({ helper: h.id, repo: t.repo });
  }
  const room = Math.max(0, MAX_HELPERS - kept.length);
  const hire = ready
    .slice(assign.length)
    .slice(0, room)
    .map((t) => ({
      to: "chief_of_staff" as const,
      role: HELPER_ROLE,
      modelFamily: HELPER_MODEL_FAMILY,
      repo: t.repo,
      reason: `Roadmap feature "${feature}" needs work in ${t.repo} (base ${t.base}).`,
    }));
  // Idle helpers with nothing to start are released too, so none sit waiting on the plan's credits.
  if (ready.length <= assign.length) release.push(...idle.map((h) => h.id));
  return { assign, hire, release };
}
