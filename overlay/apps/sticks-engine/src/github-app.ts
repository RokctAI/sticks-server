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

import type { Lent } from "./github-lent.js";
import { type AttachedFile, isDocument, isPicture, OPEN_FILE_BYTES, type OpenedFile, piece } from "./open-file.js";
import { addStarterSite } from "./site-starter.js";

export const GITHUB_INSTALLS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_github_installs (
  org_id text PRIMARY KEY,
  installation_id bigint NOT NULL,
  account text,
  updated_at timestamptz NOT NULL DEFAULT now()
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

  /** `only`: a token that GitHub itself keeps to this one repository of the installation. */
  async token(installationId: string, only?: string): Promise<string> {
    const key = only ? `${installationId} ${only.toLowerCase()}` : installationId;
    const hit = this.cache.get(key);
    if (hit && hit.expires - 5 * 60_000 > this.now()) return hit.token;
    const res = await this.fetcher(`${API}/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
      method: "POST",
      headers: { ...ghHeaders(), authorization: `Bearer ${appJwt(this.config, this.now())}`, ...(only ? { "content-type": "application/json" } : {}) },
      ...(only ? { body: JSON.stringify({ repositories: [only] }) } : {}),
    });
    if (only && res.status === 422) throw new GithubError(NOT_GIVEN, 404);
    if (res.status === 404) throw new GithubError("The Sticks GitHub App is no longer installed for this company. An admin installs it again.", 403);
    if (!res.ok) throw new GithubError(`GitHub refused the App (HTTP ${res.status})`, 502);
    const body = (await res.json()) as { token?: string; expires_at?: string };
    if (!body.token) throw new GithubError("GitHub sent no token", 502);
    this.cache.set(key, { token: body.token, expires: body.expires_at ? Date.parse(body.expires_at) : this.now() + 50 * 60_000 });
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

/** The person signed in at GitHub, and none of their owners could be taken in. */
export class NothingInstalled extends GithubError {}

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
    // From GitHub's plain sign-in, with no owner that has Sticks: next is the page where Sticks is put on one.
    if (!installationId && !setupAction) throw new NothingInstalled(notTheirs ? NOT_YOURS : "Sticks is not on any GitHub account of yours yet.", 400);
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
  "list_repos", "get_repo", "read_file", "write_file", "list_issues", "create_issue",
  "get_issue", "comment_on_issue", "list_pull_requests", "create_pull_request", "get_pull_request", "merge_pull_request",
  // Coding jobs (Ray 2026-12-11): a Stick codes with these tools only; no IDE and no builds on its computer. It
  // branches, writes files, opens a PR, then reads CI (GitHub runs builds and tests) and fixes what fails.
  "get_branch", "create_branch", "list_files", "get_checks",
  // A whole new website on the job's branch in one go (site-starter.ts).
  "add_starter_site",
] as const;
export type GithubOp = (typeof GITHUB_OPS)[number];

type Call = { method: "GET" | "POST" | "PUT" | "PATCH"; path: string; body?: Record<string, unknown> };

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const NUM = /^\d{1,10}$/;
const BRANCH = /^(?!.*\.\.)[\w./-]{1,200}$/;
const SHA = /^[0-9a-f]{40}$/;

const ENV_FILE = /^(\.env(rc|\..+)?|.+\.env)$/i;
const KEY_FILE = /^(\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|\.htpasswd|\.dockercfg|kubeconfig|credentials(\.json)?|secrets?\.(json|ya?ml|toml|ini|txt)|(.*[-_.])?service[-_]?account(s|[-_.].*)?\.json|.*firebase-adminsdk.*\.json|(key|local)\.properties|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p8|p12|pfx|ppk|jks|keystore|kdbx|tfvars|tfstate))$/i;
const KEY_FOLDER = /^(\.ssh|\.aws|\.gnupg|\.secrets?)$/i;
const SAMPLE_FILE = /\.(example|sample|template|dist)$/i;

/**
 * Whether a path in a repo is one that usually holds passwords or keys. A Stick does not open it: what a Stick reads
 * goes to a model and may end up in a chat, and no job needs the live values. Example files are fine.
 */
export function holdsKeys(path: string): boolean {
  const parts = path.split("/").filter((part) => part && part !== ".");
  const name = parts.pop() ?? "";
  if ([...parts, name].some((part) => KEY_FOLDER.test(part)) || parts.some((part) => ENV_FILE.test(part))) return true;
  return !SAMPLE_FILE.test(name) && (ENV_FILE.test(name) || KEY_FILE.test(name));
}
const KEYS_CLOSED = "That file usually holds passwords or keys, so a Stick does not open it. Nothing was read. An example file, such as .env.example, is fine.";

/** A key that stands in an ordinary file: a script, a note. Only shapes that nothing else has, since code is full of long names. */
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/;
const KEYS_IN_TEXT =
  /\b(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-(?:ant|proj|or|svcacct)-[\w-]{20,}|whsec_[A-Za-z0-9+/]{24,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{40,}|glpat-[\w-]{20,}|xox[abeprs]-[\w-]{20,}|shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}|npm_[A-Za-z0-9]{36}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35}|SG\.[\w-]{20,}\.[\w-]{40,})/g;
export const KEY_TAKEN_OUT = "[key taken out]";

/** One answer of github_list_files, and what it holds back: the engine cuts a tool's answer at 12,000 characters. */
const LIST_ROOM = 10_000;
/** How much of an issue or a pull request one answer shows. */
const BODY_CHARS = 6_000;

/**
 * What a person's Start on a code job lets its Stick do (code-jobs.ts). `done`: it handed the draft in, so only its own
 * pull request is still open to it.
 */
export type JobPass = { repo: string; change: "look" | "draft"; branch: string | null; pr: number | null; done: boolean; user?: string };

const WRITES: readonly string[] = ["write_file", "add_starter_site", "create_branch", "create_pull_request", "create_issue", "comment_on_issue", "merge_pull_request"];
/** What a Stick may still do with its own pull request after it handed the job in. */
const AFTER: readonly string[] = ["get_pull_request", "get_checks", "merge_pull_request"];
const NO_JOB = "No code job was started here. Call github_start_code_job first: its card asks the person, and you start when they press Start.";

/**
 * The tools a Stick can't use now, for a new run: they are not offered, because they would only refuse (Ray's screenshots
 * of 2026-12-28 and 29: a red "1 failed" each time before the card). "none": no job was started. "after": its job is
 * handed in. After a Start a new run begins (code-jobs.ts), and that one has them.
 */
export function outsideJob(now: "none" | "look" | "draft" | "after"): string[] {
  const open = now === "none" ? [] : now === "after" ? AFTER : now === "look" ? GITHUB_OPS.filter((op) => !WRITES.includes(op)) : GITHUB_OPS;
  const closed = GITHUB_OPS.filter((op) => op !== "list_repos" && !(open as readonly string[]).includes(op)).map((op) => `github_${op}`);
  return now === "look" || now === "draft" ? closed : [...closed, "github_finish_code_job"];
}
const nothing = (why: string, status: 400 | 403 = 403) => new GithubError(`${why} Nothing was done.`, status);

/**
 * One tool call as the job allows it: the arguments that go to GitHub, or a refusal. The branch is the job's own, so a
 * Stick can never write on the main one, which may go live by itself (Ray 2026-12-26: nothing goes live from a job).
 */
export function withinJob(op: string, args: Record<string, unknown>, job: JobPass | undefined): Record<string, unknown> {
  if (op === "list_repos") return args;
  if (!job) throw nothing(NO_JOB);
  const full = `${String(args.owner ?? "").trim()}/${String(args.repo ?? "").trim()}`;
  if (full.toLowerCase() !== job.repo.toLowerCase()) throw nothing(`The person's Start was for ${job.repo} only. For another repository, ask with github_start_code_job.`);
  if (job.done && !AFTER.includes(op)) throw nothing("That job is finished. For more work, ask with github_start_code_job.");
  if (job.change === "look" && WRITES.includes(op)) throw nothing("The person chose Only look for this job, so nothing in the repository may be changed. Write in the chat what you would change.");
  const branch = job.branch;
  switch (op) {
    case "create_branch": {
      if (branch) throw nothing(`This job already has its branch, ${branch}. Write there.`);
      const name = need(args, "branch", BRANCH).replace(/^refs\/heads\//, "");
      return { ...args, branch: name.startsWith("stick/") ? name : `stick/${name}` };
    }
    case "write_file":
      if (!branch) throw nothing("Make this job's branch first with github_create_branch.");
      // GitHub runs these files by itself, with the business's own keys.
      if (String(args.path ?? "").split("/").find((part) => part && part !== ".")?.toLowerCase() === ".github") throw nothing("A Stick does not change what is under .github, because GitHub runs it by itself. Say in the chat what should change there.");
      return { ...args, branch };
    case "add_starter_site":
      if (!branch) throw nothing("Make this job's branch first with github_create_branch.");
      return args;
    case "create_pull_request":
      if (!branch) throw nothing("Make this job's branch first with github_create_branch.");
      if (job.pr) throw nothing(`This job already has its pull request, number ${job.pr}. What you write on ${branch} goes into it.`);
      return { ...args, head: branch };
    case "merge_pull_request":
      if (!job.pr || String(args.pull_number ?? "").trim() !== String(job.pr)) throw nothing("A Stick merges only the pull request of its own code job.");
      return args;
    default:
      return args;
  }
}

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
      return { method: "GET", path: repo };
    case "read_file":
      if (holdsKeys(String(args.path ?? ""))) throw new GithubError(KEYS_CLOSED, 403);
      return { method: "GET", path: `${repo}/contents/${filePath()}${q({ ref: opt(args, "ref") })}` };
    case "write_file": {
      const content = String(args.content ?? "");
      if (content.includes(KEY_TAKEN_OUT)) throw new GithubError(`The file has a key in it that was taken out before you saw it, so writing it back would break it. Nothing was written. Tell the person which file it is: a key belongs in the secrets of the repository, not in a file.`, 400);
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
        body: { title: need(args, "title", /^[\s\S]{1,256}$/), head: need(args, "head", /^[\w./:-]{1,200}$/), base: need(args, "base", /^[\w./-]{1,200}$/), ...(opt(args, "body") ? { body: opt(args, "body") } : {}), draft: true },
      };
    case "get_pull_request":
      return { method: "GET", path: `${repo}/pulls/${need(args, "pull_number", NUM)}` };
    case "merge_pull_request":
      return { method: "PUT", path: `${repo}/pulls/${need(args, "pull_number", NUM)}/merge`, body: {} };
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

/** Every file path that fits in one answer; in a big repo the folders with how many files each holds, to open one by one. */
function listing(files: string[], folder: string, truncated: boolean): Record<string, unknown> {
  const at = folder ? `${folder}/` : "";
  const here = files.filter((f) => f.startsWith(at));
  const cut = truncated ? { truncated: true, note: "The repo has more files than GitHub lists in one go. Open a folder with github_read_file." } : {};
  if (folder && !here.length) return { files: [], note: `There is no folder ${folder} with files in it on this branch. Leave path out to see what there is.` };
  if (JSON.stringify(here).length <= LIST_ROOM) return { files: here, truncated, ...cut };
  const folders = new Map<string, number>();
  const top: string[] = [];
  for (const f of here) {
    const [first, ...rest] = f.slice(at.length).split("/");
    if (rest.length) folders.set(`${at}${first}`, (folders.get(`${at}${first}`) ?? 0) + 1);
    else top.push(f);
  }
  const out = { total: here.length, folders: {} as Record<string, number>, files: [] as string[], truncated, ...cut, next: "These are the folders with the number of files in each, and the files beside them. Call this again with path set to a folder." };
  let room = LIST_ROOM - 400;
  for (const [name, n] of [...folders].sort((x, y) => y[1] - x[1])) if ((room -= name.length + 12) > 0) out.folders[name] = n;
  for (const f of top) if ((room -= f.length + 4) > 0) out.files.push(f);
  const left = folders.size + top.length - Object.keys(out.folders).length - out.files.length;
  return left ? { ...out, left_out: left } : out;
}

type Thread = {
  number?: number; title?: string; state?: string; draft?: boolean; merged?: boolean; mergeable?: boolean | null; body?: string | null; comments?: number; html_url?: string;
  created_at?: string; updated_at?: string; user?: { login?: string } | null; labels?: Array<{ name?: string } | string>; head?: { ref?: string; sha?: string }; base?: { ref?: string }; pull_request?: unknown;
};
/** An issue or a pull request without GitHub's forty links. `chars`: how much of its text. */
function threadOf(t: Thread, chars: number): Record<string, unknown> {
  const text = withoutKeys(t.body ?? "");
  const labels = (t.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean);
  return Object.fromEntries(
    Object.entries({
      number: t.number, title: t.title, state: t.merged ? "merged" : t.state, draft: t.draft || undefined, mergeable: t.mergeable ?? undefined, by: t.user?.login, created_at: t.created_at, updated_at: t.updated_at,
      labels: labels.length ? labels : undefined, comments: t.comments || undefined, head: t.head?.ref, head_sha: t.head?.sha, base: t.base?.ref, html_url: t.html_url,
      is_pull_request: t.pull_request ? true : undefined, body: text ? piece(text, 0, chars) : undefined, body_goes_on: text.length > chars || undefined,
    }).filter(([, v]) => v !== undefined),
  );
}

const withoutKeys = (text: string): string => text.replace(KEYS_IN_TEXT, KEY_TAKEN_OUT);

/** A text file as a Stick reads it: in pieces that fit in one answer, with no key in it. */
function textOf(f: { path: string; sha: string; size: number }, whole: string, start: unknown): Record<string, unknown> {
  if (PRIVATE_KEY.test(whole)) throw new GithubError(KEYS_CLOSED, 403);
  const text = withoutKeys(whole);
  const from = Math.min(Math.max(0, Math.floor(Number(start) || 0)), text.length);
  const part = piece(text, from);
  return {
    path: f.path, sha: f.sha, size: f.size, text: part,
    ...(from + part.length < text.length ? { read_on_from: from + part.length } : {}),
    ...(text === whole ? {} : { left_out: `A key stands in this file. It was taken out and shows as ${KEY_TAKEN_OUT}. Say so to the person, without guessing what it is.` }),
  };
}

/** Makes the reply easy for a model: a file comes back as text, a repo list as names. */
export function shapeReply(op: string, body: unknown, args: Record<string, unknown> = {}): unknown {
  if (op === "read_file" && body && !Array.isArray(body) && (body as { encoding?: string }).encoding === "base64") {
    const f = body as { path: string; sha: string; size: number; content: string };
    return textOf(f, Buffer.from(f.content, "base64").toString("utf8"), args.start);
  }
  if (op === "read_file" && Array.isArray(body)) return body.map((e: { name: string; path: string; type: string }) => ({ name: e.name, path: e.path, type: e.type }));
  if (op === "get_repo") {
    const r = body as Record<string, unknown>;
    return Object.fromEntries(["full_name", "description", "private", "default_branch", "language", "size", "archived", "open_issues_count", "pushed_at", "html_url"].filter((k) => r[k] !== undefined && r[k] !== null).map((k) => [k, r[k]]));
  }
  if ((op === "list_issues" || op === "list_pull_requests") && Array.isArray(body)) return body.map((t: Thread) => threadOf(t, 160));
  if (op === "get_issue" || op === "get_pull_request") return threadOf(body as Thread, BODY_CHARS);
  if (op === "create_issue" || op === "create_pull_request") return threadOf(body as Thread, 160);
  if (op === "write_file") {
    const w = body as { content?: { path?: string; sha?: string }; commit?: { sha?: string } };
    return { written: true, path: w.content?.path, sha: w.content?.sha, commit: w.commit?.sha };
  }
  if (op === "get_branch") {
    const b = body as { name?: string; commit?: { sha?: string } };
    return { name: b.name, sha: b.commit?.sha };
  }
  if (op === "list_files") {
    const t = body as { tree?: { path: string; type: string }[]; truncated?: boolean };
    const files = (t.tree ?? []).filter((e) => e.type === "blob").map((e) => e.path);
    return listing(files, String(args.path ?? "").replace(/^(\.?\/)+|\/+$/g, "").replace(/^\.$/, ""), Boolean(t.truncated));
  }
  if (op === "get_checks") {
    const runs = (body as { check_runs?: { name: string; status: string; conclusion: string | null; details_url?: string; output?: { title?: string | null; summary?: string | null } }[] }).check_runs ?? [];
    return runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion, details_url: r.details_url, summary: [r.output?.title, r.output?.summary].filter(Boolean).join(": ").slice(0, 800) }));
  }
  if (op === "list_repos") return ((body as { repositories?: { full_name: string; private: boolean; description: string | null }[] }).repositories ?? []).map((r) => ({ full_name: r.full_name, private: r.private, description: r.description }));
  return body;
}

export type GithubDeps = {
  query: SqlQuery;
  fetcher: Fetch;
  tokens: InstallationTokens | undefined;
  installHint: string;
  /** What this person's other businesses lend the Stick's business now (github-lent.ts). Asked at every call. */
  lent?: (stick: string, userId: string) => Promise<Lent[]>;
  openFile?: ((stickId: string, file: AttachedFile) => Promise<OpenedFile>) | undefined;
};

const NOT_GIVEN = "the repo may not be one the company gave the Sticks App";

/** Why GitHub found nothing, and what to do next: it says "Not Found" for a wrong path as for a repo it doesn't show. */
const notFound = (op: string, args: Record<string, unknown>): string => {
  if (op === "read_file" && args.path) return `There is no ${String(args.path)} there${args.ref ? ` on ${String(args.ref)}` : ""}. Look at the names with github_list_files or read the folder above it, and mind capital letters.`;
  if (args.ref || op === "get_branch") return `There is no branch or commit ${String(args.ref ?? args.branch)} there. github_get_repo says what the main branch is called.`;
  if (args.issue_number || args.pull_number) return `There is no number ${String(args.issue_number ?? args.pull_number)} there. github_list_issues and github_list_pull_requests show what there is.`;
  return `T${NOT_GIVEN.slice(1)}. github_list_repos shows those.`;
};

/**
 * One GitHub tool call for a Stick, with its company's installation token and within the code job a person started.
 * `userId`: the person whose ask this is. Only their other businesses' repositories come in beside the company's own.
 */
export async function runGithubTool(deps: GithubDeps, stickId: string, op: string, asked: Record<string, unknown>, job?: JobPass, userId?: string): Promise<unknown> {
  if (!deps.tokens) throw new GithubError("GitHub is not set up on this server (the Sticks GitHub App's secrets are missing). Nothing was done.", 503);
  const args = withinJob(op, asked, job);
  const starter = op === "add_starter_site";
  const call = githubCall(starter ? "get_repo" : op, args);
  const installations = await installationsForStick(deps.query, stickId);
  const lent = userId && deps.lent ? await deps.lent(stickId, userId) : [];
  if (!installations.length && !lent.length) throw new GithubError(`GitHub is not connected for this company. ${deps.installHint} Nothing was done.`, 403);
  const send = async (installation: string, c: Call, only?: string): Promise<{ status: number; ok: boolean; body: unknown }> => {
    const res = await deps.fetcher(`${API}${c.path}`, {
      method: c.method,
      headers: { ...ghHeaders(), authorization: `Bearer ${await deps.tokens!.token(installation, only)}`, ...(c.body ? { "content-type": "application/json" } : {}) },
      ...(c.body ? { body: JSON.stringify(c.body) } : {}),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // keep text
    }
    return { status: res.status, ok: res.ok, body };
  };
  const must = (r: { status: number; ok: boolean; body: unknown }): unknown => {
    if (r.ok) return r.body;
    const message = (r.body as { message?: string })?.message ?? `HTTP ${r.status}`;
    if (r.status === 429 || (r.status === 403 && /rate limit/i.test(message))) throw new GithubError("GitHub lets nobody ask so often. Go on with what you have, or try again in a few minutes.", 403);
    if (r.status >= 500) throw new GithubError("GitHub did not answer. Try once more in a minute.", 502);
    throw new GithubError(r.status === 404 ? notFound(op, args) : message, r.status === 404 ? 404 : r.status === 403 ? 403 : 400);
  };
  if (op === "list_repos") {
    // Every connected account's repos, in one list.
    const all: unknown[] = [];
    const seen = new Set<string>();
    const places = [...installations.map((i) => ({ i, picked: undefined as Set<string> | undefined })), ...lent.flatMap((l) => l.installations.map((i) => ({ i, picked: new Set(l.repos.map((r) => r.toLowerCase())) })))];
    for (const { i, picked } of places) {
      for (let page = 1; page <= 10; page++) {
        const r = await send(i.id, { ...call, path: `${call.path}&page=${page}` });
        if (!r.ok) break;
        const some = shapeReply(op, r.body) as unknown[];
        // Of another business only what its owner picked, and nothing twice.
        for (const repo of some) {
          const name = String((repo as { full_name?: unknown })?.full_name ?? "").toLowerCase();
          if ((picked && !picked.has(name)) || seen.has(name)) continue;
          seen.add(name);
          all.push(repo);
        }
        if (some.length < 100) break;
      }
    }
    return all;
  }
  // The installation on the repo's owner; the first one when none matches by name.
  const owner = String(args.owner ?? "").trim().toLowerCase();
  const repo = String(args.repo ?? "").trim();
  const own = installations.find((i) => i.account.toLowerCase() === owner);
  const from = own ? undefined : lent.find((l) => l.repos.some((r) => r.toLowerCase() === `${owner}/${repo}`.toLowerCase()))?.installations.find((i) => i.account.toLowerCase() === owner);
  const installation = (own ?? from ?? installations[0])?.id;
  if (!installation) throw new GithubError(`Not Found: ${NOT_GIVEN}`, 404);
  const only = from ? repo : undefined;
  if (op === "merge_pull_request") return merge(args, job!, (c) => send(installation, c, only).then(must));
  if (starter) return addStarterSite(args, call.path, job!.branch!, (c) => send(installation, c, only).then(must));
  let res = await send(installation, call, only);
  // A private repository on GitHub's free plan has no drafts: then it is an ordinary pull request, which goes live as little.
  if (op === "create_pull_request" && res.status === 422 && /draft/i.test(JSON.stringify(res.body))) {
    res = await send(installation, { ...call, body: { ...call.body, draft: false } }, only);
  }
  const body = must(res);
  // A link in the repo can lead to such a file under another name: GitHub's answer names the file it read.
  const readPath = op === "read_file" && !Array.isArray(body) ? (body as { path?: unknown })?.path : undefined;
  if (typeof readPath === "string" && holdsKeys(readPath)) throw new GithubError(KEYS_CLOSED, 403);
  if (op === "get_checks") return [...(shapeReply(op, body) as unknown[]), ...(await hostStates(call.path, (c) => send(installation, c, only)))];
  if (op === "read_file" && body && !Array.isArray(body)) return readFile(deps, stickId, body as RepoFile, args, (path) => send(installation, { method: "GET", path }, only).then(must));
  return shapeReply(op, body, args);
}

/** What the engine itself does in one repository of the business, for a story that may go up (stories.ts). Never for a Stick's own tool. */
export type RepoDoor = {
  repo: string;
  file: (path: string) => Promise<{ text: string; sha: string } | undefined>;
  /** A new branch from the newest commit of the main one. */
  branch: (name: string) => Promise<void>;
  /** Writes one new file there and answers the commit. */
  put: (path: string, text: string, message: string, branch: string) => Promise<string>;
  /** What GitHub's checks and the website's host say of a commit. */
  states: (sha: string) => Promise<Array<{ name: string; state: "good" | "failed" | "waits"; said: string }>>;
  merge: (branch: string, message: string) => Promise<void>;
  forget: (branch: string) => Promise<void>;
  remove: (path: string, sha: string, message: string) => Promise<void>;
};

/** Only a repository that this business itself gave Sticks: what another business of the same owner lends is for the chat. */
export async function repoDoor(deps: GithubDeps, stickId: string, repo: string): Promise<RepoDoor | undefined> {
  const [, owner, name] = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/.exec(repo) ?? [];
  const installation = owner ? (await installationsForStick(deps.query, stickId)).find((i) => i.account.toLowerCase() === owner.toLowerCase()) : undefined;
  if (!deps.tokens || !installation) return undefined;
  const at = `/repos/${owner}/${name}`;
  const call = async (method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: Record<string, unknown>) => {
    const res = await deps.fetcher(`${API}${at}${path}`, {
      method,
      headers: { ...ghHeaders(), authorization: `Bearer ${await deps.tokens!.token(installation.id, name)}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, ok: res.ok, answer };
  };
  const must = async (method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: Record<string, unknown>) => {
    const r = await call(method, path, body);
    if (r.ok) return r.answer;
    throw new GithubError(r.status >= 500 ? "GitHub did not answer." : `GitHub refused it: ${String(r.answer.message ?? `HTTP ${r.status}`).slice(0, 200)}.`, r.status === 403 || r.status === 404 ? r.status : 400);
  };
  const of = (path: string) => `/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
  const here = await call("GET", "");
  const main = here.ok && typeof here.answer.default_branch === "string" ? here.answer.default_branch : undefined;
  if (!main) return undefined;
  return {
    repo: typeof here.answer.full_name === "string" ? here.answer.full_name : repo,
    file: async (path) => {
      const r = await call("GET", `${of(path)}?ref=${encodeURIComponent(main)}`);
      if (r.status === 404) return undefined;
      if (!r.ok || typeof r.answer.sha !== "string") throw new GithubError("GitHub did not answer.", 502);
      return { text: Buffer.from(String(r.answer.content ?? ""), "base64").toString("utf8"), sha: r.answer.sha };
    },
    branch: async (branch) => {
      const head = (await must("GET", `/git/ref/${encodeURI(`heads/${main}`)}`)) as { object?: { sha?: string } };
      await must("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: head.object?.sha });
    },
    put: async (path, text, message, branch) => {
      const r = (await must("PUT", of(path), { message, content: Buffer.from(text, "utf8").toString("base64"), branch })) as { commit?: { sha?: string } };
      return String(r.commit?.sha ?? "");
    },
    states: async (sha) => {
      const runs = ((await must("GET", `/commits/${sha}/check-runs?per_page=50`)).check_runs ?? []) as Array<{ name: string; status: string; conclusion: string | null; output?: { title?: string | null } }>;
      const host = ((await must("GET", `/commits/${sha}/status?per_page=50`)).statuses ?? []) as Array<{ context: string; state: string; description?: string | null }>;
      return [
        ...runs.map((r) => ({ name: r.name, state: r.status !== "completed" ? ("waits" as const) : ["success", "neutral", "skipped"].includes(r.conclusion ?? "") ? ("good" as const) : ("failed" as const), said: r.output?.title ?? "" })),
        ...host.map((h) => ({ name: h.context, state: h.state === "pending" ? ("waits" as const) : h.state === "success" ? ("good" as const) : ("failed" as const), said: h.description ?? "" })),
      ];
    },
    merge: async (branch, message) => void (await must("POST", "/merges", { base: main, head: branch, commit_message: message })),
    forget: async (branch) => void (await call("DELETE", `/git/refs/${encodeURI(`heads/${branch}`)}`)),
    remove: async (path, sha, message) => void (await must("DELETE", of(path), { message, sha, branch: main })),
  };
}

/** A website's host, such as Vercel, says on the commit whether the site could be built: in GitHub's older list, not among the checks. */
async function hostStates(checks: string, send: (c: Call) => Promise<{ ok: boolean; body: unknown }>): Promise<unknown[]> {
  const r = await send({ method: "GET", path: checks.replace(/\/check-runs\?.*$/, "/status?per_page=50") });
  const list = (r.ok && (r.body as { statuses?: Array<{ context: string; state: string; description?: string | null; target_url?: string | null }> })?.statuses) || [];
  return list.map((s) => ({ name: s.context, status: s.state === "pending" ? "in_progress" : "completed", conclusion: s.state === "pending" ? null : s.state, details_url: s.target_url ?? undefined, summary: (s.description ?? "").slice(0, 800) }));
}

type RepoFile = { type?: string; path: string; sha: string; size: number; content?: string; encoding?: string };

/** A file of a repo: its text, or what a PDF, a Word or Excel file or a picture says (open-file.ts). */
async function readFile(deps: GithubDeps, stickId: string, f: RepoFile, args: Record<string, unknown>, get: (path: string) => Promise<unknown>): Promise<unknown> {
  if (f.type && f.type !== "file") return { path: f.path, type: f.type, note: "This is a link, not a file." };
  if (f.size > OPEN_FILE_BYTES) return { path: f.path, size: f.size, opened: false, why: "It is too large to open here." };
  // Above 1 MB GitHub leaves the content out of this answer.
  const whole = f.size && !f.content ? ((await get(`/repos/${need(args, "owner", NAME)}/${need(args, "repo", NAME)}/git/blobs/${need(f, "sha", SHA)}`)) as RepoFile) : f;
  const data = new Uint8Array(Buffer.from(whole.content ?? "", "base64"));
  const at = { path: f.path, sha: f.sha, size: f.size };
  if (isDocument(data) || isPicture(data)) {
    if (!deps.openFile) return { ...at, opened: false, why: "Files of this kind can't be opened on this server." };
    return { path: f.path, sha: f.sha, ...(await deps.openFile(stickId, { name: f.path.split("/").at(-1) ?? "", data, start: args.start, page: args.page, from: "repo" })) };
  }
  if (data.subarray(0, 8000).includes(0)) return { ...at, opened: false, why: "It is not a text, a PDF, a Word or Excel file or a picture, so there is nothing to read in it." };
  return textOf(at, Buffer.from(data).toString("utf8"), args.start);
}

/** Merges the job's own pull request, as it stands now: a draft is marked ready first, which only GraphQL can do. */
async function merge(args: Record<string, unknown>, job: JobPass, send: (c: Call) => Promise<unknown>): Promise<unknown> {
  const call = githubCall("merge_pull_request", args);
  const pr = (await send(githubCall("get_pull_request", args))) as { draft?: boolean; node_id?: string; merged?: boolean; head?: { sha?: string; ref?: string } };
  if (pr.merged) return { merged: true, note: "It was merged already." };
  if (!pr.head?.sha || pr.head.ref !== job.branch) throw nothing("That pull request is not the one of this job.");
  if (pr.draft) {
    const answer = (await send({ method: "POST", path: "/graphql", body: { query: "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }", variables: { id: pr.node_id } } })) as { errors?: { message?: string }[] };
    if (answer.errors?.length) throw nothing(`GitHub would not take it out of draft (${answer.errors[0]?.message ?? "no reason given"}).`);
  }
  return send({ ...call, body: { sha: pr.head.sha } });
}
