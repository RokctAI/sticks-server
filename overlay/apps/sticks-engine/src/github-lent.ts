// GitHub that one business connected, lent to another business of the same owner (Ray 2026-12-28: "Maybe give plugins
// option to toggle so they get shared across my businesses", and "Just make sure no leak to businesses I don't own").
//
// Pulsar keeps who lent what to whom, and looks each time whether the person who asked owns both businesses now (core
// pulsar/shared_apps.py). Nothing of its answer is kept here: every use asks again, so a business that is sold or taken off
// has nothing at its next call. The connection stays with the business that made it; no token goes to the other one, and the
// token of a call opens only the one repository that the call is for (github-app.ts).
import { ensureInstallsTable, type SqlQuery } from "./github-app.js";
import type { GatewayCall } from "./plugin-tools.js";
import { ensureTenantsTable, PLATFORM_BUSINESS_TENANT } from "./tenants.js";

export type Lent = { installations: { id: string; account: string }[]; repos: string[] };

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

type Answer = { lent?: unknown; above?: unknown } | null | undefined;
const ask = async (call: GatewayCall | undefined): Promise<Answer> => (call ? ((await call("api.shared_apps.lent", { app: "github" }).catch(() => undefined)) as Answer) : undefined);

/** Whether the person who asked owns both this business and Sticks Platforms, so that GitHub belongs up there. */
export const platformIsAbove = async (call: GatewayCall | undefined): Promise<boolean> => (await ask(call))?.above === true;

/** What the person who asked this Stick may use here from their other businesses. Any doubt, and it is nothing. */
export async function lentGithub(query: SqlQuery, stick: string, call: GatewayCall | undefined): Promise<Lent[]> {
  const answer = await ask(call);
  if (!Array.isArray(answer?.lent)) return []; // also a Pulsar from before this call
  await ensureTenantsTable(query);
  await ensureInstallsTable(query);
  const out: Lent[] = [];
  for (const row of answer.lent as Array<{ home?: unknown; repos?: unknown }>) {
    const repos = Array.isArray(row?.repos) ? row.repos.filter((r): r is string => typeof r === "string" && REPO.test(r)) : [];
    if (typeof row?.home !== "string" || !row.home || !repos.length) continue;
    // Sticks Platforms registers under either of its names; every other business under its own.
    const installations = (await query(
      `SELECT g.installation_id::text AS id, coalesce(g.account, '') AS account FROM sticks_tenants t JOIN sticks_github_installs g ON g.org_id = t.org_id
        WHERE (CASE WHEN $1 = $2 THEN t.platform ELSE t.tenant = $1 AND NOT t.platform END)
          AND NOT EXISTS (SELECT 1 FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $3 AND s."organizationId" = t.org_id)
        ORDER BY g.updated_at`,
      [row.home, PLATFORM_BUSINESS_TENANT, stick],
    )) as Lent["installations"];
    if (installations.length) out.push({ installations, repos });
  }
  return out;
}
