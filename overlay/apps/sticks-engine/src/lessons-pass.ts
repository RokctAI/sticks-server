// A short pass to Supacharge's lessons for this server's own Pulsar (Ray 2026-12-27, agent queue item 447: "Build it so
// it uses hub connection"). The lessons are kept in a private repo of the platform's own. Instead of a key on the server,
// Pulsar asks here for a GitHub installation token of the hub's own connection (github-app.ts), narrowed to that one repo
// and to reading. GitHub ends it after an hour.
//
// Who can't get one: every other business and every Stick. The route takes the engine secret, which no person, app or Stick holds; it
// takes no business, repo or right from the caller; no Stick tool names it; and the connection is looked up by the platform
// flag, never by who asks. A pass, or what GitHub said, is never written into an error or a log.
import { appJwt, ensureInstallsTable, GithubError, type Fetch, type GithubAppConfig, type SqlQuery } from "./github-app.js";
import { ensureTenantsTable } from "./tenants.js";

export const LESSONS_OWNER = "RokctAI";
export const LESSONS_REPO = "lessons";
/** A pass is handed out again until it has this long left, so a long download still ends on it. */
const LEFT_MS = 10 * 60_000;

type Pass = { token: string; expires_at: string };

/** The hub's own GitHub connection to the account that holds the lessons. */
async function hubInstallation(query: SqlQuery): Promise<string | undefined> {
  await ensureTenantsTable(query);
  await ensureInstallsTable(query);
  const rows = (await query(
    `SELECT g.installation_id::text AS id FROM sticks_github_installs g JOIN sticks_tenants t ON t.org_id = g.org_id
      WHERE t.platform AND lower(g.account) = lower($1) ORDER BY g.updated_at DESC LIMIT 1`,
    [LESSONS_OWNER],
  )) as { id: string }[];
  return rows[0]?.id;
}

/** Whether GitHub gave what was asked and nothing more: this one repo, to read only. */
function onlyTheLessons(body: { permissions?: Record<string, string>; repositories?: { full_name?: string }[] }): boolean {
  const { metadata, ...rights } = body.permissions ?? {};
  const repos = body.repositories ?? [];
  return (
    (metadata === undefined || metadata === "read") &&
    Object.keys(rights).length === 1 &&
    rights.contents === "read" &&
    repos.length === 1 &&
    repos[0]?.full_name?.toLowerCase() === `${LESSONS_OWNER}/${LESSONS_REPO}`.toLowerCase()
  );
}

export class LessonsPass {
  private kept?: { installation: string; pass: Pass };
  constructor(private config: GithubAppConfig | undefined, private query: SqlQuery, private fetcher: Fetch, private now = () => Date.now()) {}

  async get(): Promise<Pass> {
    if (!this.config) throw new GithubError("GitHub is not set up on this server", 503);
    // Asked every time, so a pass stops being handed out as soon as the hub disconnects GitHub.
    const installation = await hubInstallation(this.query);
    if (!installation) throw new GithubError("The hub has not connected the GitHub account that holds the lessons", 404);
    const kept = this.kept;
    if (kept?.installation === installation && Date.parse(kept.pass.expires_at) - LEFT_MS > this.now()) return kept.pass;
    const res = await this.fetcher(`https://api.github.com/app/installations/${encodeURIComponent(installation)}/access_tokens`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "sticks-engine",
        authorization: `Bearer ${appJwt(this.config, this.now())}`,
      },
      body: JSON.stringify({ repositories: [LESSONS_REPO], permissions: { contents: "read" } }),
    }).catch(() => {
      throw new GithubError("GitHub did not answer", 502);
    });
    if (res.status === 404) throw new GithubError("The hub's GitHub connection has ended. The owner connects it again.", 403);
    if (res.status === 422) throw new GithubError("The hub's GitHub connection does not include the lessons. The owner adds that repo on GitHub.", 403);
    if (!res.ok) throw new GithubError(`GitHub refused the App (HTTP ${res.status})`, 502);
    const body = (await res.json().catch(() => ({}))) as { token?: string; expires_at?: string; permissions?: Record<string, string>; repositories?: { full_name?: string }[] };
    if (!body.token || !body.expires_at || Number.isNaN(Date.parse(body.expires_at))) throw new GithubError("GitHub sent no pass", 502);
    if (!onlyTheLessons(body)) throw new GithubError("GitHub sent a pass that opens more than the lessons, so it is not used", 502);
    const pass = { token: body.token, expires_at: body.expires_at };
    this.kept = { installation, pass };
    return pass;
  }
}
