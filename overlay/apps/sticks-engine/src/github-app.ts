// GitHub through the Sticks GitHub App (Ray 2026-12-06: "GitHub app is fine"). Not only for code: a Stick reads a
// company's research or docs repos the same way. Ray creates one App; each company installs it on the repos it
// picks, and the engine makes a short-lived installation token for every call. Nobody pastes a token, and the model
// never sees one.
//
// Secrets (engine secrets folder): github_app_id, github_app_private_key (the App's .pem), github_app_slug (the
// App's URL name, for the install link). Without them the GitHub tools say GitHub is not set up.
// Which company has which installation: sticks_github_installs (org_id -> installation_id), saved when GitHub sends
// the admin back to the App's Setup URL (/internal/github/setup) with a state this engine signed for that
// organization and an OAuth code (the App requests user authorization during installation). The installation id in
// the URL is never trusted alone: ids are sequential, so the engine exchanges the code for the installing user's
// token and saves the id only if it is in that user's own GET /user/installations list, that user manages it
// (managesInstallation: the list also holds accounts where they may only read one repo), and no other company already
// has it. Secrets also needed: github_app_client_id, github_app_client_secret.
import { createHmac, createSign, timingSafeEqual } from "node:crypto";

export const GITHUB_INSTALLS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_github_installs (
  org_id text PRIMARY KEY,
  installation_id bigint NOT NULL,
  account text,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

/** The repos each Stick attached to itself (Ray 2026-12-07: like a Claude thread attaches a repo). */
export const GITHUB_ATTACHED_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_github_attached (
  stick_id text NOT NULL,
  repo text NOT NULL,
  name text,
  attached_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (stick_id, repo)
)`;

export type SqlQuery = (text: string, values?: unknown[]) => Promise<unknown[]>;
export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export type GithubAppConfig = { appId: string; privateKey: string; slug: string; clientId: string; clientSecret: string };

export class GithubError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 502 | 503) {
    super(message);
  }
}

const API = "https://api.github.com";
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** The App's own JWT (RS256, 9 minutes, backdated a minute for clock drift), per GitHub's docs. */
export function appJwt(config: GithubAppConfig, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60;
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat, exp: iat + 600, iss: config.appId }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(config.privateKey);
  return `${head}.${body}.${b64url(sig)}`;
}

/** Installation tokens, cached until five minutes before they expire. */
export class InstallationTokens {
  private cache = new Map<string, { token: string; expires: number }>();
  constructor(private config: GithubAppConfig, private fetcher: Fetch, private now = () => Date.now()) {}

  async token(installationId: string): Promise<string> {
    const hit = this.cache.get(installationId);
    if (hit && hit.expires - 5 * 60_000 > this.now()) return hit.token;
    const res = await this.fetcher(`${API}/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
      method: "POST",
      headers: { ...ghHeaders(), authorization: `Bearer ${appJwt(this.config, this.now())}` },
    });
    if (res.status === 404) throw new GithubError("The Sticks GitHub App is no longer installed for this company. An admin installs it again.", 403);
    if (!res.ok) throw new GithubError(`GitHub refused the App (HTTP ${res.status})`, 502);
    const body = (await res.json()) as { token?: string; expires_at?: string };
    if (!body.token) throw new GithubError("GitHub sent no token", 502);
    this.cache.set(installationId, { token: body.token, expires: body.expires_at ? Date.parse(body.expires_at) : this.now() + 50 * 60_000 });
    return body.token;
  }
}

function ghHeaders(): Record<string, string> {
  return { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "sticks-engine" };
}

// ---- install link and setup ------------------------------------------------------------------------------------

/** A state that ties an install to one organization for an hour: org.expiry.hmac. */
export function signState(org: string, secret: string, now = Date.now()): string {
  const payload = `${b64url(org)}.${Math.floor(now / 1000) + 3600}`;
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

export function verifyState(state: string, secret: string, now = Date.now()): string | undefined {
  const [org, exp, mac] = state.split(".");
  if (!org || !exp || !mac) return undefined;
  const want = createHmac("sha256", secret).update(`${org}.${exp}`).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
  if (Number(exp) * 1000 < now) return undefined;
  return Buffer.from(org, "base64url").toString("utf8");
}

export function installLink(config: GithubAppConfig, org: string, secret: string): string {
  return `https://github.com/apps/${encodeURIComponent(config.slug)}/installations/new?state=${encodeURIComponent(signState(org, secret))}`;
}

/** Exchanges the OAuth code GitHub sent with the installer for that user's token (GitHub's web flow). */
export async function userTokenFromCode(fetcher: Fetch, config: GithubAppConfig, code: string): Promise<string> {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(code)) throw new GithubError("GitHub sent no sign-in code. Open Connect GitHub again.", 400);
  const res = await fetcher("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "sticks-engine" },
    body: JSON.stringify({ client_id: config.clientId, client_secret: config.clientSecret, code }),
  });
  const body = (res.ok ? await res.json() : {}) as { access_token?: string };
  if (!body.access_token) throw new GithubError("GitHub did not accept the sign-in. Open Connect GitHub again.", 400);
  return body.access_token;
}

type UserInstallation = { id: number; account?: { login?: string; id?: number; type?: string } };

/** The most pages of repos (100 each) read to see whether someone manages an installation. */
const MANAGES_MAX_PAGES = 50;

/**
 * Whether this person may hand the installation to a company: it is on their own GitHub account, or they administer
 * every repo it covers, so the company's Sticks get nothing this person could not already do themselves. The App has no
 * permission to read an organization's members, so their admin right on the repos is what tells.
 */
async function managesInstallation(fetcher: Fetch, tokens: InstallationTokens, userToken: string, me: number, i: UserInstallation): Promise<boolean> {
  if (i.account?.type === "User") return i.account.id === me;
  const read = async (path: string, token: string) => {
    const res = await fetcher(`${API}${path}`, { headers: { ...ghHeaders(), authorization: `Bearer ${token}` } });
    if (res.status >= 500) throw new GithubError("GitHub did not answer. Open Connect GitHub again in a minute.", 502);
    return res.ok ? ((await res.json()) as { total_count?: number; repositories?: { permissions?: { admin?: boolean } }[] }) : undefined;
  };
  let administers = 0;
  for (let page = 1; ; page++) {
    if (page > MANAGES_MAX_PAGES) return false;
    const list = (await read(`/user/installations/${i.id}/repositories?per_page=100&page=${page}`, userToken))?.repositories;
    if (!list || list.some((r) => r.permissions?.admin !== true)) return false;
    administers += list.length;
    if (list.length < 100) break;
  }
  if (!administers) return false;
  const all = (await read("/installation/repositories?per_page=1", await tokens.token(String(i.id))))?.total_count;
  return typeof all === "number" && administers >= all;
}

const NOT_YOURS = "Only the owner of that GitHub account, or someone who is an admin of every repository Sticks was given there, can connect it. Nothing was saved.";

/** Moves a table made when a company could hold one installation to one row per (company, installation). */
let installsTableReady = false;
export async function ensureInstallsTable(query: SqlQuery): Promise<void> {
  if (installsTableReady) return;
  await query(GITHUB_INSTALLS_TABLE_SQL, []);
  const pk = (await query(
    `SELECT count(*)::int AS n FROM information_schema.key_column_usage WHERE table_name = 'sticks_github_installs' AND constraint_name = 'sticks_github_installs_pkey'`,
    [],
  )) as { n: number }[];
  if ((pk[0]?.n ?? 2) < 2) {
    await query(`ALTER TABLE sticks_github_installs DROP CONSTRAINT IF EXISTS sticks_github_installs_pkey`, []);
    await query(`ALTER TABLE sticks_github_installs ADD PRIMARY KEY (org_id, installation_id)`, []);
  }
  installsTableReady = true;
}

/** For tests: the next [ensureInstallsTable] checks the table again. */
export function resetInstallsTableCheck(): void {
  installsTableReady = false;
}

/**
 * Saves what GitHub sent back. One company can hold several GitHub accounts (Ray 2026-12-14: he connected RokctAI,
 * then sticksplatform, and only the second showed). The installing user's own installations of this App are read with
 * their token, so an id is never trusted alone; the one in the URL (if any) and every other installation they manage
 * (managesInstallation) that no other company holds are saved. GitHub sends no installation id when the App was already on the account,
 * or when the install waits for an org owner's approval: the first case is caught by this sweep, the second is said.
 */
export async function saveInstallation(
  query: SqlQuery,
  fetcher: Fetch,
  config: GithubAppConfig,
  org: string,
  installationId: string,
  code: string,
  setupAction = "",
): Promise<string[]> {
  if (installationId && !/^\d{1,20}$/.test(installationId)) throw new GithubError("bad installation_id", 400);
  const userToken = await userTokenFromCode(fetcher, config, code);
  const asUser = { headers: { ...ghHeaders(), authorization: `Bearer ${userToken}` } };
  const mine: UserInstallation[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetcher(`${API}/user/installations?per_page=100&page=${page}`, asUser);
    if (!res.ok) throw new GithubError("GitHub would not list your installations", 502);
    const list = ((await res.json()) as { installations?: UserInstallation[] }).installations ?? [];
    mine.push(...list);
    if (list.length < 100) break;
  }
  if (installationId && !mine.some((i) => String(i.id) === installationId)) {
    throw new GithubError("That GitHub installation is not one you can manage. Nothing was saved.", 403);
  }
  const who = await fetcher(`${API}/user`, asUser);
  const me = who.ok ? ((await who.json()) as { id?: number }).id : undefined;
  if (typeof me !== "number") throw new GithubError("GitHub would not say who you are. Open Connect GitHub again.", 502);
  const tokens = new InstallationTokens(config, fetcher);
  await ensureInstallsTable(query);
  const saved: string[] = [];
  let notTheirs = false;
  for (const i of mine) {
    const id = String(i.id);
    const holders = ((await query(`SELECT org_id FROM sticks_github_installs WHERE installation_id = $1`, [id])) as { org_id: string }[]).map((r) => r.org_id);
    if (holders.some((holder) => holder !== org)) {
      if (id === installationId) throw new GithubError("That GitHub installation is already connected to another company. Nothing was saved.", 403);
      continue;
    }
    // One this company already holds was checked when it was saved.
    if (!holders.length && !(await managesInstallation(fetcher, tokens, userToken, me, i))) {
      if (id === installationId) throw new GithubError(NOT_YOURS, 403);
      notTheirs = true;
      continue;
    }
    const account = i.account?.login ?? null;
    await query(
      `INSERT INTO sticks_github_installs (org_id, installation_id, account, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id, installation_id) DO UPDATE SET account = EXCLUDED.account, updated_at = now()`,
      [org, id, account],
    );
    saved.push(account ?? "");
  }
  if (!saved.length) {
    throw new GithubError(
      setupAction === "request"
        ? "GitHub sent your request to the organization's owner. Once they approve it, open Connect GitHub again."
        : notTheirs
          ? NOT_YOURS
          : "GitHub did not say which account you installed Sticks on. Open Connect GitHub again and pick the account.",
      400,
    );
  }
  return saved;
}

/** For the app's GitHub row: is the App on this server, and which GitHub accounts this company connected. */
export async function githubStatus(
  query: SqlQuery,
  org: string,
  configured: boolean,
): Promise<{ configured: boolean; connected: boolean; account: string | null; accounts: string[] }> {
  if (!configured) return { configured: false, connected: false, account: null, accounts: [] };
  await ensureInstallsTable(query);
  const rows = (await query(`SELECT account FROM sticks_github_installs WHERE org_id = $1 ORDER BY updated_at`, [org])) as { account: string | null }[];
  const accounts = rows.map((r) => r.account ?? "").filter(Boolean);
  return { configured: true, connected: rows.length > 0, account: accounts.join(", ") || null, accounts };
}

/** The Stick's company's installations, with the GitHub account each is on. */
export async function installationsForStick(query: SqlQuery, stickId: string): Promise<{ id: string; account: string }[]> {
  await ensureInstallsTable(query);
  const rows = (await query(
    `SELECT g.installation_id::text AS id, coalesce(g.account, '') AS account FROM bots b JOIN spaces s ON s.id = b."spaceId" JOIN sticks_github_installs g ON g.org_id = s."organizationId" WHERE b.id = $1 ORDER BY g.updated_at`,
    [stickId],
  )) as { id: string; account: string }[];
  return rows;
}

// ---- the tools -------------------------------------------------------------------------------------------------

export const GITHUB_OPS = [
  "list_repos", "attach_repo", "detach_repo", "get_repo", "read_file", "write_file", "list_issues", "create_issue",
  "get_issue", "comment_on_issue", "list_pull_requests", "create_pull_request", "get_pull_request", "merge_pull_request",
  // Coding jobs (Ray 2026-12-11): a Stick codes with these tools only; no IDE and no builds on its computer. It
  // branches, writes files, opens a PR, then reads CI (GitHub runs builds and tests) and fixes what fails.
  "get_branch", "create_branch", "list_files", "get_checks",
] as const;
export type GithubOp = (typeof GITHUB_OPS)[number];

type Call = { method: "GET" | "POST" | "PUT"; path: string; body?: Record<string, unknown> };

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const NUM = /^\d{1,10}$/;
const BRANCH = /^(?!.*\.\.)[\w./-]{1,200}$/;
const SHA = /^[0-9a-f]{40}$/;
export const LIST_FILES_MAX = 3000;

const ENV_FILE = /^(\.env(rc|\..+)?|.+\.env)$/i;
const KEY_FILE = /^(\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|credentials(\.json)?|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx|ppk|jks|keystore))$/i;
const SAMPLE_FILE = /\.(example|sample|template|dist)$/i;

/**
 * Whether a path in a repo is one that usually holds passwords or keys. A Stick does not open it: what a Stick reads
 * goes to a model and may end up in a chat, and no job needs the live values. Example files are fine.
 */
export function holdsKeys(path: string): boolean {
  const parts = path.split("/").filter((part) => part && part !== ".");
  const name = parts.pop() ?? "";
  if (parts.some((part) => ENV_FILE.test(part))) return true;
  return !SAMPLE_FILE.test(name) && (ENV_FILE.test(name) || KEY_FILE.test(name));
}
const KEYS_CLOSED = "That file usually holds passwords or keys, so a Stick does not open it. Nothing was read. An example file, such as .env.example, is fine.";

const OWN_BRANCH = "A Stick writes only on a branch of its own, never on the main one. Nothing was written. Make a branch with github_create_branch and give its name as branch, then open a pull request.";

function need(args: Record<string, unknown>, key: string, re: RegExp): string {
  const v = String(args[key] ?? "").trim();
  if (!re.test(v)) throw new GithubError(`${key} is required`, 400);
  return v;
}
const opt = (args: Record<string, unknown>, key: string) => (typeof args[key] === "string" && args[key] ? String(args[key]) : undefined);

/** Maps one tool call to a GitHub API call. Only these; owner and repo are checked names. */
export function githubCall(op: string, args: Record<string, unknown>): Call {
  if (op === "list_repos") return { method: "GET", path: "/installation/repositories?per_page=100" };
  const repo = `/repos/${need(args, "owner", NAME)}/${need(args, "repo", NAME)}`;
  const q = (pairs: Record<string, string | undefined>) => {
    const s = new URLSearchParams(Object.entries(pairs).filter((e): e is [string, string] => Boolean(e[1]))).toString();
    return s ? `?${s}` : "";
  };
  const filePath = () => {
    const p = String(args.path ?? "").replace(/^\/+/, "");
    if (p.split("/").some((part) => part === ".." )) throw new GithubError("bad path", 400);
    return p.split("/").map(encodeURIComponent).join("/");
  };
  switch (op as GithubOp) {
    case "get_repo":
    case "attach_repo":
      return { method: "GET", path: repo };
    case "read_file":
      if (holdsKeys(String(args.path ?? ""))) throw new GithubError(KEYS_CLOSED, 403);
      return { method: "GET", path: `${repo}/contents/${filePath()}${q({ ref: opt(args, "ref") })}` };
    case "write_file": {
      const content = String(args.content ?? "");
      const message = need(args, "message", /^[\s\S]{1,500}$/);
      if (!filePath()) throw new GithubError("path is required", 400);
      return {
        method: "PUT",
        path: `${repo}/contents/${filePath()}`,
        body: { message, content: Buffer.from(content, "utf8").toString("base64"), ...(opt(args, "sha") ? { sha: opt(args, "sha") } : {}), ...(opt(args, "branch") ? { branch: opt(args, "branch") } : {}) },
      };
    }
    case "list_issues":
      return { method: "GET", path: `${repo}/issues${q({ state: opt(args, "state"), per_page: "30" })}` };
    case "create_issue":
      return { method: "POST", path: `${repo}/issues`, body: { title: need(args, "title", /^[\s\S]{1,256}$/), ...(opt(args, "body") ? { body: opt(args, "body") } : {}) } };
    case "get_issue":
      return { method: "GET", path: `${repo}/issues/${need(args, "issue_number", NUM)}` };
    case "comment_on_issue":
      return { method: "POST", path: `${repo}/issues/${need(args, "issue_number", NUM)}/comments`, body: { body: need(args, "body", /^[\s\S]{1,65000}$/) } };
    case "list_pull_requests":
      return { method: "GET", path: `${repo}/pulls${q({ state: opt(args, "state"), per_page: "30" })}` };
    case "create_pull_request":
      return {
        method: "POST",
        path: `${repo}/pulls`,
        body: { title: need(args, "title", /^[\s\S]{1,256}$/), head: need(args, "head", /^[\w./:-]{1,200}$/), base: need(args, "base", /^[\w./-]{1,200}$/), ...(opt(args, "body") ? { body: opt(args, "body") } : {}) },
      };
    case "get_pull_request":
      return { method: "GET", path: `${repo}/pulls/${need(args, "pull_number", NUM)}` };
    case "merge_pull_request":
      return { method: "PUT", path: `${repo}/pulls/${need(args, "pull_number", NUM)}/merge`, body: {} };
    case "detach_repo":
      return { method: "GET", path: repo };
    case "get_branch":
      return { method: "GET", path: `${repo}/branches/${encodeURIComponent(need(args, "branch", BRANCH))}` };
    case "create_branch":
      return { method: "POST", path: `${repo}/git/refs`, body: { ref: `refs/heads/${need(args, "branch", BRANCH)}`, sha: need(args, "sha", SHA) } };
    case "list_files":
      return { method: "GET", path: `${repo}/git/trees/${encodeURIComponent(need(args, "ref", BRANCH))}?recursive=1` };
    case "get_checks":
      return { method: "GET", path: `${repo}/commits/${encodeURIComponent(need(args, "ref", BRANCH))}/check-runs?per_page=50` };
    default:
      throw new GithubError("unknown GitHub operation", 404);
  }
}

/** Makes the reply easy for a model: a file comes back as text, a repo list as names. */
export function shapeReply(op: string, body: unknown): unknown {
  if (op === "read_file" && body && !Array.isArray(body) && (body as { encoding?: string }).encoding === "base64") {
    const f = body as { path: string; sha: string; size: number; content: string };
    return { path: f.path, sha: f.sha, size: f.size, text: Buffer.from(f.content, "base64").toString("utf8") };
  }
  if (op === "read_file" && Array.isArray(body)) return body.map((e: { name: string; path: string; type: string }) => ({ name: e.name, path: e.path, type: e.type }));
  if (op === "get_branch") {
    const b = body as { name?: string; commit?: { sha?: string } };
    return { name: b.name, sha: b.commit?.sha };
  }
  if (op === "list_files") {
    const t = body as { tree?: { path: string; type: string }[]; truncated?: boolean };
    const files = (t.tree ?? []).filter((e) => e.type === "blob").map((e) => e.path);
    return { files: files.slice(0, LIST_FILES_MAX), truncated: Boolean(t.truncated) || files.length > LIST_FILES_MAX };
  }
  if (op === "get_checks") {
    const runs = (body as { check_runs?: { name: string; status: string; conclusion: string | null; details_url?: string; output?: { title?: string | null; summary?: string | null } }[] }).check_runs ?? [];
    return runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion, details_url: r.details_url, summary: [r.output?.title, r.output?.summary].filter(Boolean).join(": ").slice(0, 800) }));
  }
  if (op === "list_repos") return ((body as { repositories?: { full_name: string; private: boolean; description: string | null }[] }).repositories ?? []).map((r) => ({ full_name: r.full_name, private: r.private, description: r.description }));
  return body;
}

/** One GitHub tool call for a Stick, with its company's installation token. */
export async function runGithubTool(
  deps: { query: SqlQuery; fetcher: Fetch; tokens: InstallationTokens | undefined; installHint: string },
  stickId: string,
  op: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (!deps.tokens) throw new GithubError("GitHub is not set up on this server (the Sticks GitHub App's secrets are missing). Nothing was done.", 503);
  const call = githubCall(op, args);
  await deps.query(GITHUB_ATTACHED_TABLE_SQL, []);
  const full = op === "list_repos" ? "" : `${String(args.owner).trim()}/${String(args.repo).trim()}`.toLowerCase();
  const attached = async () =>
    ((await deps.query(`SELECT repo FROM sticks_github_attached WHERE stick_id = $1`, [stickId])) as { repo: string }[]).map((r) => r.repo);
  if (op === "detach_repo") {
    await deps.query(`DELETE FROM sticks_github_attached WHERE stick_id = $1 AND repo = $2`, [stickId, full]);
    return { detached: full };
  }
  if (op !== "list_repos" && op !== "attach_repo" && !(await attached()).includes(full)) {
    throw new GithubError(`${full} is not attached to you. Attach it first with github_attach_repo (github_list_repos shows the repos you can attach). Nothing was done.`, 403);
  }
  const installations = await installationsForStick(deps.query, stickId);
  if (!installations.length) throw new GithubError(`GitHub is not connected for this company. ${deps.installHint} Nothing was done.`, 403);
  const get = async (installation: string, path: string) =>
    deps.fetcher(`${API}${path}`, { headers: { ...ghHeaders(), authorization: `Bearer ${await deps.tokens!.token(installation)}` } });
  const send = async (installation: string) => {
    const token = await deps.tokens!.token(installation);
    return deps.fetcher(`${API}${call.path}`, {
      method: call.method,
      headers: { ...ghHeaders(), authorization: `Bearer ${token}`, ...(call.body ? { "content-type": "application/json" } : {}) },
      ...(call.body ? { body: JSON.stringify(call.body) } : {}),
    });
  };
  if (op === "list_repos") {
    // Every connected account's repos, in one list.
    const all: unknown[] = [];
    for (const i of installations) {
      const r = await send(i.id);
      if (!r.ok) continue;
      all.push(...(shapeReply(op, await r.json()) as unknown[]));
    }
    const mine = new Set(await attached());
    return (all as { full_name: string }[]).map((r) => ({ ...r, attached: mine.has(r.full_name.toLowerCase()) }));
  }
  // The installation on the repo's owner; the first one when none matches by name.
  const owner = String(args.owner ?? "").trim().toLowerCase();
  const installation = (installations.find((i) => i.account.toLowerCase() === owner) ?? installations[0]!).id;
  // A Stick writes on a branch of its own, never on the main one: what is there may go live by itself.
  if (op === "write_file") {
    const branch = opt(args, "branch");
    const about = branch ? await get(installation, `/repos/${String(args.owner).trim()}/${String(args.repo).trim()}`) : undefined;
    const main = about?.ok ? ((await about.json()) as { default_branch?: string }).default_branch : undefined;
    if (!branch || !main || branch.replace(/^refs\/heads\//, "").toLowerCase() === main.toLowerCase()) throw new GithubError(OWN_BRANCH, 403);
  }
  const res = await send(installation);
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // keep text
  }
  if (!res.ok) {
    const message = (body as { message?: string })?.message ?? `HTTP ${res.status}`;
    throw new GithubError(res.status === 404 ? `${message}: the repo may not be one the company gave the Sticks App` : message, res.status === 404 ? 404 : res.status === 403 ? 403 : 400);
  }
  if (op === "attach_repo") {
    // The GET above proved the company's installation can see the repo.
    const name = (body as { full_name?: string }).full_name ?? full;
    await deps.query(`INSERT INTO sticks_github_attached (stick_id, repo, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [stickId, full, name]);
    return { attached: name, note: `Added ${name} to this chat` };
  }
  // A link in the repo can lead to such a file under another name: GitHub's answer names the file it read.
  const readPath = op === "read_file" && !Array.isArray(body) ? (body as { path?: unknown })?.path : undefined;
  if (typeof readPath === "string" && holdsKeys(readPath)) throw new GithubError(KEYS_CLOSED, 403);
  return shapeReply(op, body);
}

/** A Stick's attached repos, oldest first, only when the signed-in session's active company owns the Stick. */
export async function attachedForMember(query: SqlQuery, sessionToken: string, stickId: string, now = new Date()): Promise<{ repo: string; attached_at: string }[]> {
  await query(GITHUB_ATTACHED_TABLE_SQL, []);
  const rows = (await query(
    `SELECT coalesce(a.name, a.repo) AS repo, a.attached_at FROM sticks_github_attached a
       JOIN bots b ON b.id = a.stick_id JOIN spaces s ON s.id = b."spaceId"
       JOIN session se ON se."activeOrganizationId" = s."organizationId"
       JOIN member m ON m."userId" = se."userId" AND m."organizationId" = se."activeOrganizationId"
     WHERE se.token = $1 AND se."expiresAt" > $2 AND a.stick_id = $3 ORDER BY a.attached_at`,
    [sessionToken, now, stickId],
  )) as { repo: string; attached_at: Date | string }[];
  return rows.map((r) => ({ repo: r.repo, attached_at: new Date(r.attached_at).toISOString() }));
}
