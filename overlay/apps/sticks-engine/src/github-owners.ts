// The GitHub owners (a person's account or an organization) of a business, one by one, for GitHub's page in the app
// (Ray 2026-12-27: "It shows sticksplatforms need rokct too and in it's page should have disconnect per repo owner").
// Which owner may be connected, and by whom, is github-app.ts' own check (foundInstallations); nothing here loosens it.
import { appJwt, ensureInstallsTable, type Fetch, type GithubAppConfig, GithubError, installLink, type InstallationTokens, type LinkFor, signState, type SqlQuery } from "./github-app.js";

/** What the app needs to show a Disconnect beside each owner: the installation's id with its name. */
export async function githubOwners(query: SqlQuery, org: string): Promise<{ id: string; account: string }[]> {
  await ensureInstallsTable(query);
  return (await query(
    `SELECT installation_id::text AS id, account FROM sticks_github_installs WHERE org_id = $1 AND coalesce(account, '') <> '' ORDER BY updated_at`,
    [org],
  )) as { id: string; account: string }[];
}

/**
 * GitHub's sign-in for this App. foundInstallations then offers every owner of that person that has Sticks already.
 * GitHub's install page can't do that: for an owner that has the App it sends nobody back to us.
 */
export function ownersLink(config: GithubAppConfig, link: LinkFor, secret: string): string {
  return `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(config.clientId)}&state=${encodeURIComponent(signState(link, secret))}`;
}

/**
 * Where Connect goes. A business with no owner yet starts at the sign-in, so owners that have Sticks already come in at
 * once (after a clean start they all do, and the install page would leave the person there); when there is none, the
 * setup page sends them on to the install page (`NothingInstalled`). With an owner connected it is the install page.
 */
export async function connectLink(query: SqlQuery, config: GithubAppConfig, link: LinkFor, secret: string): Promise<string> {
  await ensureInstallsTable(query);
  const held = (await query(`SELECT 1 FROM sticks_github_installs WHERE org_id = $1 LIMIT 1`, [link.org])) as unknown[];
  return held.length ? installLink(config, link, secret) : ownersLink(config, link, secret);
}

/**
 * Takes Sticks off one owner, at GitHub first: from then on GitHub refuses every key we made for it, also one that is
 * still in use. Only taken off here, it would come back by itself with the next owner somebody connects. When GitHub
 * doesn't do it, nothing changes and the person is told. The business's other owners stay.
 */
export async function disconnectOwner(query: SqlQuery, fetcher: Fetch, config: GithubAppConfig, org: string, installationId: string): Promise<string> {
  if (!/^\d{1,20}$/.test(installationId)) throw new GithubError("Which GitHub owner to disconnect is missing. Nothing was changed.", 400);
  await ensureInstallsTable(query);
  const [row] = (await query(`SELECT account FROM sticks_github_installs WHERE org_id = $1 AND installation_id = $2`, [org, installationId])) as { account: string | null }[];
  if (!row) throw new GithubError("That GitHub owner is not connected to this business. Nothing was changed.", 404);
  const res = await fetcher(`https://api.github.com/app/installations/${installationId}`, {
    method: "DELETE",
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "sticks-engine",
      authorization: `Bearer ${appJwt(config)}`,
    },
  }).catch(() => undefined);
  // 404: somebody took it off at GitHub already.
  if (!res || !(res.ok || res.status === 404)) throw new GithubError("GitHub did not take Sticks off. Nothing was changed. Try again in a minute.", 502);
  await query(`DELETE FROM sticks_github_installs WHERE org_id = $1 AND installation_id = $2`, [org, installationId]);
  return row.account ?? "";
}

/** The repositories that the business itself gave Sticks, for its owner to pick from (github-lent.ts). Never a lent one. */
export async function ownRepos(query: SqlQuery, fetcher: Fetch, tokens: InstallationTokens, org: string): Promise<string[]> {
  const names: string[] = [];
  for (const { id } of await githubOwners(query, org)) {
    for (let page = 1; page <= 10; page++) {
      const res = await fetcher(`https://api.github.com/installation/repositories?per_page=100&page=${page}`, {
        headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "sticks-engine", authorization: `Bearer ${await tokens.token(id)}` },
      });
      if (!res.ok) throw new GithubError("GitHub did not list the repositories. Try again in a minute.", 502);
      const some = (((await res.json()) as { repositories?: Array<{ full_name?: unknown }> }).repositories ?? []).map((r) => r.full_name).filter((n): n is string => typeof n === "string");
      names.push(...some);
      if (some.length < 100) break;
    }
  }
  return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}
