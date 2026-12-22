// Delete account (Ray 2026-12-12; app stores require it). The person's Pulsar site deletes the Pulsar account and
// posts {site, user} here with its caller key or the engine secret, so the engine drops what it holds for them:
// sessions, org and space memberships, the guest and platform administrator markers, sign-in accounts and the user
// row. Where other engine rows still point at the user row, it is emptied instead (no email, name "Deleted"), so
// nothing is orphaned.
// The apps they connected in the engine go too (agent queue item 403): the connection rows and half-finished sign-ins,
// which have no link to the user row and would stay behind, and the stored logins, which go with that row. The provider
// is then asked to end the access by upstream's own cleanup job, which tries again while the provider is down and
// never holds up the delete. Connections a business shares have no user and are not touched. What a person connects
// through Pulsar (Gmail, Xero and the rest) is kept there and goes with the Pulsar account (core plugin_connections.py).
// The hub admin is never deleted (Ray 2026-12-12).
import { type BackgroundJob, connectionCleanupJob } from "../../../packages/adapter-kit/src/index.ts";
import type { SqlQuery } from "./plugin-draft-store.js";
import { engineUserId, type Tenant } from "./tenants.js";

export class AccountDeleteRefused extends Error {}

/** Tables that keep a person's app sign-ins with no link to the user row. */
const UNLINKED_SIGN_INS = ["mcp_oauth_sessions", "model_oauth_sessions", "meeting_calendar_connections", "connections"];
/** Those that go with the user row; emptied by hand only when that row has to stay. */
const LINKED_SIGN_INS = ["mcp_servers", "messaging_installations", "vault_credentials", "bot_secrets", "user_model_credentials", "user_voice_credentials", "secrets"];

type ConnectionRow = { spaceId: string; connectorId: string; provider: string; providerRef: string };

export async function deleteEngineAccount(
  query: SqlQuery,
  tenant: Pick<Tenant, "userPrefix" | "legacy" | "platform">,
  pulsarUser: string,
  enqueue?: (job: BackgroundJob) => Promise<unknown>,
): Promise<{ deleted: boolean; emptied: boolean }> {
  if (!pulsarUser || pulsarUser.includes("/")) throw new AccountDeleteRefused("bad user");
  if (tenant.platform && pulsarUser === "Administrator") throw new AccountDeleteRefused("hub_admin_cannot_delete");
  const id = engineUserId(tenant, pulsarUser);
  const found = (await query(`SELECT 1 FROM "user" WHERE id = $1`, [id])) as unknown[];
  if (found.length === 0) return { deleted: false, emptied: false };
  const connected = (await query(
    `SELECT "spaceId", "connectorId", provider, "providerRef" FROM connections
     WHERE "userId" = $1 AND "spaceId" IS NOT NULL AND "providerRef" <> '' AND status IN ('connected', 'pending', 'error')`,
    [id],
  )) as ConnectionRow[];
  for (const table of UNLINKED_SIGN_INS) await query(`DELETE FROM ${table} WHERE "userId" = $1`, [id]);
  await query(`DELETE FROM session WHERE "userId" = $1`, [id]);
  await query(`DELETE FROM member WHERE "userId" = $1`, [id]);
  await query(`DELETE FROM space_members WHERE "userId" = $1`, [id]);
  await query(`DELETE FROM sticks_guest WHERE user_id = $1`, [id]);
  await query(`DELETE FROM sticks_platform_caller WHERE user_id = $1`, [id]);
  // Whose day a Stick planned (day-plan.ts): its own routine for it stops too.
  await query(`UPDATE routines SET active = false, "nextRunAt" = NULL WHERE id IN (SELECT routine_id FROM sticks_day_plan_owners WHERE user_id = $1)`, [id]);
  await query(`DELETE FROM sticks_day_plan_owners WHERE user_id = $1`, [id]);
  await query(`DELETE FROM sticks_day_plans WHERE user_id = $1`, [id]);
  await query(`DELETE FROM account WHERE "userId" = $1`, [id]);
  const result = await dropUserRow(query, id);
  if (enqueue) await endAccess(connected, id, enqueue);
  return result;
}

async function dropUserRow(query: SqlQuery, id: string): Promise<{ deleted: boolean; emptied: boolean }> {
  try {
    await query(`DELETE FROM "user" WHERE id = $1`, [id]);
    return { deleted: true, emptied: false };
  } catch {
    // Other rows (chats, Sticks the person made) still name this user: keep the row, empty what identifies them.
    for (const table of LINKED_SIGN_INS) await query(`DELETE FROM ${table} WHERE "userId" = $1`, [id]);
    await query(`UPDATE "user" SET name = 'Deleted', email = $2, image = NULL, "updatedAt" = now() WHERE id = $1`,
      [id, `deleted-${id.replace(/[^A-Za-z0-9._-]/g, "-")}@deleted.sticks.invalid`]);
    return { deleted: false, emptied: true };
  }
}

/** Asks for each access to be ended at its provider. The rows are gone, so nothing of theirs counts as in use. */
async function endAccess(connected: ConnectionRow[], userId: string, enqueue: (job: BackgroundJob) => Promise<unknown>): Promise<void> {
  for (const { spaceId, connectorId, provider, providerRef } of connected) {
    // A row that names only the app stands for whatever accounts this person has there, as in upstream's own cleanup.
    const ref = providerRef === provider ? {} : { ref: providerRef };
    try {
      await enqueue(connectionCleanupJob({ spaceId, userId, connectorId, provider, ...ref }));
    } catch (e) {
      console.error(JSON.stringify({ msg: "deleted account: could not ask for an access to be ended", connectorId, provider, error: e instanceof Error ? e.message : String(e) }));
    }
  }
}
