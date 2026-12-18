// Allowed websites per Stick for its computer jobs (queue item 66; Ray 2026-12-07: "each Stick's allowed sites are set
// from outside"). Each job VM reaches the web only through its proxy (sandbox/vm-proxy.ts), and the proxy lets through
// only the hosts on the job's list. Before this, the engine sent no list and the helper let every job reach any public
// site ("*"). Now:
// - Each Stick's list is a short starter list (package registries and code hosts) plus the sites its owner allowed.
//   The list is saved here in the engine for now (sticks_job_sites); the hub keeps it later and the engine will read it
//   from there (queue item 66, hub part).
// - Every site a job was refused is logged (sticks_job_site_refusals), with how often and when.
// - A refused site becomes one ask card in the Stick's chat: "Keep it blocked" or "Allow <site>". The app marks the
//   first answer Recommended, so keeping it blocked comes first: an unknown site is not nudged open. Only the Stick's
//   owner may answer. Allow adds the site to the list; keeping it blocked is remembered, so the owner is not asked
//   about that site again.
//   Plain code: no model turn, no credits.
// STICKS_JOB_SITES=any turns the lists off again (every job reaches any public site, as before), without a release.
import type { SqlQuery } from "./plugin-draft-store.js";
import type { Lead, PostedAsk } from "./tender-asks.js";

/** Every Stick's jobs may reach these: where code installs come from. Subdomains are covered too. */
export const STARTER_JOB_SITES: readonly string[] = [
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "github.com",
  "githubusercontent.com",
];

/** The proxy takes at most 50 sites per job (sandbox/helper.ts sitesFrom). */
export const MAX_JOB_SITES = 50;
/** At most this many open "allow this site?" cards per Stick, so a job that hits many sites does not flood the chat. */
export const MAX_OPEN_SITE_ASKS = 3;

/** The card's two buttons: allow names the site, so the owner sees what they allow. */
export function jobSiteActions(site: string): ReadonlyArray<{ id: string; label: string }> {
  return [
    { id: "deny", label: "Keep it blocked" },
    { id: "allow", label: `Allow ${site}` },
  ];
}
export const JOB_SITE_TASK = "Website ask for a computer job (posted without a model turn)";

export const JOB_SITES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_job_sites (
  bot_id text NOT NULL,
  site text NOT NULL,
  added_by text NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bot_id, site)
)`;

export const JOB_SITE_REFUSALS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_job_site_refusals (
  bot_id text NOT NULL,
  site text NOT NULL,
  refused integer NOT NULL DEFAULT 1,
  first_at timestamptz NOT NULL DEFAULT now(),
  last_at timestamptz NOT NULL DEFAULT now(),
  run_id text,
  message_id text,
  answer text,
  PRIMARY KEY (bot_id, site)
)`;

/** A host name as the proxy compares it: lower case, no trailing dot, plain names only (no IPs, ports or paths). */
export function cleanSite(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const site = value.trim().toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(site) || site.length > 253) return undefined;
  if (/^\d+(\.\d+){3}$/.test(site)) return undefined;
  return site;
}

/** True when `site` is covered by an entry of `list` (the entry itself or a subdomain of it), as the proxy decides. */
export function siteCovered(site: string, list: readonly string[]): boolean {
  return list.some((entry) => site === entry || site.endsWith(`.${entry}`));
}

/** The card's one line. The Stick posts it in its own chat, so it speaks as the Stick. */
export function jobSiteAskText(site: string): { text: string; detail: string } {
  return {
    text: `Can my computer jobs reach ${site}? It was blocked just now.`,
    detail: `A job on my computer tried to reach ${site}, which is not on my allowed websites, so it was stopped. Allow adds it to the list; if you keep it blocked, I will not ask about it again.`,
  };
}

export type JobSiteDeps = {
  query: SqlQuery;
  /** The Stick behind a Stick id: its space and owner. Undefined for an unknown or archived Stick. */
  stick: (botId: string) => Promise<Lead | undefined>;
  postAsk: (lead: Lead, text: string, detail: string, actions: ReadonlyArray<{ id: string; label: string }>) => Promise<PostedAsk | undefined>;
  postNote: (lead: Lead, text: string) => Promise<void>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
};

let tablesMade: Promise<unknown> | undefined;
/** Makes both tables once per engine process (and again after a failure). */
async function ensureTables(query: SqlQuery): Promise<void> {
  tablesMade ??= (async () => {
    await query(JOB_SITES_TABLE_SQL, []);
    await query(JOB_SITE_REFUSALS_TABLE_SQL, []);
  })().catch((error: unknown) => {
    tablesMade = undefined;
    throw error;
  });
  await tablesMade;
}

/** For tests: forget that the tables were made. */
export function resetJobSiteTables(): void {
  tablesMade = undefined;
}

/** The sites a Stick's job may reach: the starter list, then the owner's own, at most MAX_JOB_SITES in all. */
export async function jobSitesFor(deps: Pick<JobSiteDeps, "query">, botId: string): Promise<string[]> {
  await ensureTables(deps.query);
  const rows = (await deps.query(`SELECT site FROM sticks_job_sites WHERE bot_id = $1 ORDER BY added_at`, [botId])) as Array<{ site: string }>;
  const sites = [...STARTER_JOB_SITES];
  for (const { site } of rows) {
    if (!siteCovered(site, sites)) sites.push(site);
  }
  return sites.slice(0, MAX_JOB_SITES);
}

/**
 * Logs each site a job of this Stick was refused, and posts an ask for each new one: never for a site the owner
 * already answered or is being asked about, and no more than MAX_OPEN_SITE_ASKS open at once. Returns the sites asked.
 */
export async function jobSitesRefused(deps: JobSiteDeps, botId: string, refused: readonly string[]): Promise<string[]> {
  await ensureTables(deps.query);
  const sites = [...new Set(refused.map(cleanSite).filter((s): s is string => s !== undefined))];
  if (!sites.length) return [];
  const asked: string[] = [];
  let lead: Lead | undefined;
  for (const site of sites) {
    const rows = (await deps.query(
      `INSERT INTO sticks_job_site_refusals AS r (bot_id, site) VALUES ($1, $2)
         ON CONFLICT (bot_id, site) DO UPDATE SET refused = r.refused + 1, last_at = now()
         RETURNING r.run_id, r.answer`,
      [botId, site],
    )) as Array<{ run_id: string | null; answer: string | null }>;
    const row = rows[0];
    if (!row || row.run_id || row.answer) continue;
    const open = (await deps.query(
      `SELECT count(*)::int AS n FROM sticks_job_site_refusals WHERE bot_id = $1 AND run_id IS NOT NULL AND answer IS NULL`,
      [botId],
    )) as Array<{ n: number }>;
    if ((open[0]?.n ?? 0) >= MAX_OPEN_SITE_ASKS) continue;
    lead ??= await deps.stick(botId);
    if (!lead) return asked;
    const { text, detail } = jobSiteAskText(site);
    const ask = await deps.postAsk(lead, text, detail, jobSiteActions(site));
    if (!ask) continue;
    await deps.query(`UPDATE sticks_job_site_refusals SET run_id = $3, message_id = $4 WHERE bot_id = $1 AND site = $2`, [
      botId,
      site,
      ask.runId,
      ask.messageId,
    ]);
    asked.push(site);
  }
  return asked;
}

export type JobSiteAnswer = { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string };

/**
 * The ask-answer hook: true when the card was a job-site card (taken here), false for any other card. Only the Stick's
 * owner may answer; anyone else is told so and the card stays open.
 */
export async function answerJobSiteAsk(deps: JobSiteDeps, input: JobSiteAnswer): Promise<boolean> {
  await ensureTables(deps.query);
  const rows = (await deps.query(
    `SELECT r.bot_id, r.site, r.answer, b."spaceId" AS space_id, b."userId" AS user_id
       FROM sticks_job_site_refusals r JOIN bots b ON b.id = r.bot_id WHERE r.run_id = $1 AND r.message_id = $2`,
    [input.runId, input.messageId],
  )) as Array<{ bot_id: string; site: string; answer: string | null; space_id: string; user_id: string }>;
  const ask = rows[0];
  if (!ask) return false;
  const lead: Lead = { id: ask.bot_id, spaceId: ask.space_id, userId: ask.user_id };
  const answer = input.answer.trim().toLowerCase();
  if (ask.answer || ask.space_id !== input.spaceId) return true;
  if (answer !== "allow" && answer !== "deny") return true;
  if (input.answeredByUserId !== ask.user_id) {
    await deps.postNote(lead, `Only the owner of this Stick can decide which websites its jobs may reach. ${ask.site} is still blocked.`);
    return true;
  }
  const claimed = (await deps.query(
    `UPDATE sticks_job_site_refusals SET answer = $3 WHERE run_id = $1 AND message_id = $2 AND answer IS NULL RETURNING 1`,
    [input.runId, input.messageId, answer],
  )) as unknown[];
  if (!claimed.length) return true;
  if (answer === "allow") {
    await deps.query(`INSERT INTO sticks_job_sites (bot_id, site, added_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [
      ask.bot_id,
      ask.site,
      input.answeredByUserId,
    ]);
  }
  await deps.closeAsk({ runId: input.runId, messageId: input.messageId, answer });
  await deps.postNote(
    lead,
    answer === "allow"
      ? `${ask.site} is now on my allowed websites. Ask me to run the job again and it can reach it.`
      : `${ask.site} stays blocked for my computer jobs. I will not ask about it again.`,
  );
  return true;
}
