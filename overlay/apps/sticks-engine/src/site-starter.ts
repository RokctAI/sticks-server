// A ready news or blog site in a business's own repository, in one go (Ray 2027-01-02: a blog without a website gets one
// in Next.js, in the customer's own GitHub and on the host they pick). Written one file at a time by a model it would
// use several times the credits. It works inside the code job that the person started: on the job's own branch, as a
// draft, so nothing goes live from it. The site itself stands in site-starters/news.

import { GithubError } from "./github-app.js";
import { SITE_STARTERS } from "./site-starters.generated.js";

type Send = (call: { method: "GET" | "POST" | "PATCH"; path: string; body?: Record<string, unknown> }) => Promise<unknown>;

/** What a repository may hold before the site: what GitHub puts in a new one. Anything else may be somebody's site. */
const NEW_REPO = /^(readme(\.md)?|licen[sc]e(\.md|\.txt)?|\.gitignore|\.gitattributes)$/i;
const SETTINGS = "content/site.json";

const line = (args: Record<string, unknown>, key: string, most: number): string => {
  const v = String(args[key] ?? "").replace(/\s+/g, " ").trim();
  if (!v || v.length > most) throw new GithubError(`${key} is needed, with at most ${most} characters. Nothing was done.`, 400);
  return v;
};

/** The starter's files with the business's own words in them. Pure; tested. */
export function starterFiles(args: Record<string, unknown>): Record<string, string> {
  const files = SITE_STARTERS.news!;
  const name = line(args, "name", 60);
  const tagline = line(args, "tagline", 140);
  const language = String(args.language ?? "en-ZA").trim() || "en-ZA";
  if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(language)) throw new GithubError("language is a short code, such as en-ZA. Nothing was done.", 400);
  const settings = { ...(JSON.parse(files[SETTINGS]!) as Record<string, unknown>), name, tagline, language };
  return { ...files, [SETTINGS]: `${JSON.stringify(settings, null, 2)}\n` };
}

/** Puts the starter on the job's branch as one commit. `repo`: /repos/owner/name, checked by the caller. */
export async function addStarterSite(args: Record<string, unknown>, repo: string, branch: string, send: Send): Promise<Record<string, unknown>> {
  const files = starterFiles(args);
  const head = ((await send({ method: "GET", path: `${repo}/git/ref/${encodeURI(`heads/${branch}`)}` })) as { object: { sha: string } }).object.sha;
  const base = (await send({ method: "GET", path: `${repo}/git/trees/${head}?recursive=1` })) as { sha: string; tree: Array<{ path: string; type: string }>; truncated?: boolean };
  const there = base.tree.filter((f) => f.type !== "tree" && !NEW_REPO.test(f.path)).map((f) => f.path);
  if (base.truncated || there.length) {
    throw new GithubError(`There is already something in this repository (${there.slice(0, 3).join(", ") || "many files"}), and the starter site is only for a new one. Work with what stands there. Nothing was done.`, 400);
  }
  const tree = Object.entries(files).map(([path, content]) => ({ path, mode: "100644", type: "blob", content }));
  const made = (await send({ method: "POST", path: `${repo}/git/trees`, body: { base_tree: base.sha, tree } })) as { sha: string };
  const commit = (await send({ method: "POST", path: `${repo}/git/commits`, body: { message: `Start the website ${JSON.parse(files[SETTINGS]!).name}`, tree: made.sha, parents: [head] } })) as { sha: string };
  await send({ method: "PATCH", path: `${repo}/git/refs/${encodeURI(`heads/${branch}`)}`, body: { sha: commit.sha, force: false } });
  return {
    written: true,
    commit: commit.sha,
    files: Object.keys(files),
    next: `The site stands on your branch. Read AGENTS.md there once: it says how a story is written. Then fill in the topics, the color and the email address in ${SETTINGS}, read the pages under content/pages with the person's answers in mind, and open the pull request.`,
  };
}
