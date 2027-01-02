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
// A chat they sent to Sticks Platforms (job-feedback.ts) is erased.
// The Sticks they made stay with the business, and with them the chats and routines, all under the old id. Whoever signs
// up next with their email gets an id of their own (tenants.ts nameIsFree; agent queue item 1130), so none of it becomes
// theirs and no Stick takes their word for the old person's.
// The hub admin is never deleted (Ray 2026-12-12).
// Leaving a business (agent queue item 454; POST /internal/users/leave {site, user, apps}): Pulsar posts it when somebody
// is taken off the business, or their account there is switched off or holds a weaker Sticks role. It ends their sessions,
// open chats, place and teach links there. Their user row stays, and with it the Sticks they made for the business and the
// chats, so somebody who is let in again finds them. With apps, what they connected goes too, as with a deleted account.
import { type BackgroundJob, connectionCleanupJob } from "../../../packages/adapter-kit/src/index.ts";
import { forgetSender } from "./job-feedback.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { engineUserId, nameIsFree, ownsPlatform, type Tenant } from "./tenants.js";

export class AccountDeleteRefused extends Error {}

/** Tables that keep a person's app sign-ins with no link to the user row. */
const UNLINKED_SIGN_INS = ["mcp_oauth_sessions", "model_oauth_sessions", "meeting_calendar_connections", "connections"];
/** Those that go with the user row; emptied by hand only when that row has to stay. */
const LINKED_SIGN_INS = ["mcp_servers", "messaging_installations", "vault_credentials", "bot_secrets", "user_model_credentials", "user_voice_credentials", "secrets"];

type ConnectionRow = { spaceId: string; connectorId: string; provider: string; providerRef: string };

/** The engine's id for a person who may be put out; refuses the hub admin and another tenant's ids. */
export function leaverId(tenant: Pick<Tenant, "userPrefix" | "legacy" | "platform">, pulsarUser: string): string {
  if (!pulsarUser || pulsarUser.includes("/")) throw new AccountDeleteRefused("bad user");
  const id = engineUserId(tenant, pulsarUser);
  if (ownsPlatform(tenant, id)) throw new AccountDeleteRefused("hub_admin_cannot_delete");
  return id;
}

/** Their sessions, place and the links that work without a session. */
async function endPlace(query: SqlQuery, id: string): Promise<void> {
  await query(`DELETE FROM session WHERE "userId" = $1`, [id]);
  await query(`DELETE FROM member WHERE "userId" = $1`, [id]);
  await query(`DELETE FROM space_members WHERE "userId" = $1`, [id]);
  await query(`DELETE FROM sticks_guest WHERE user_id = $1`, [id]);
  await query(`DELETE FROM sticks_platform_caller WHERE user_id = $1`, [id]);
  await query(`DELETE FROM sticks_teach_tokens WHERE user_id = $1`, [id]);
}

/** The app sign-ins with no link to the user row go; returns those whose access is still to be ended at the provider. */
async function dropSignIns(query: SqlQuery, id: string): Promise<ConnectionRow[]> {
  const connected = (await query(
    `SELECT "spaceId", "connectorId", provider, "providerRef" FROM connections
     WHERE "userId" = $1 AND "spaceId" IS NOT NULL AND "providerRef" <> '' AND status IN ('connected', 'pending', 'error')`,
    [id],
  )) as ConnectionRow[];
  for (const table of UNLINKED_SIGN_INS) await query(`DELETE FROM ${table} WHERE "userId" = $1`, [id]);
  return connected;
}

/** Puts a person out of the tenant's Sticks. Returns the engine's id for them, so what they have open can be closed. */
export async function leaveEngine(
  query: SqlQuery,
  tenant: Pick<Tenant, "userPrefix" | "legacy" | "platform">,
  pulsarUser: string,
  apps: boolean,
  enqueue?: (job: BackgroundJob) => Promise<unknown>,
): Promise<string> {
  const id = leaverId(tenant, pulsarUser);
  await endPlace(query, id);
  if (apps) {
    const connected = await dropSignIns(query, id);
    for (const table of LINKED_SIGN_INS) await query(`DELETE FROM ${table} WHERE "userId" = $1`, [id]);
    if (enqueue) await endAccess(connected, id, enqueue);
  }
  return id;
}

export async function deleteEngineAccount(
  query: SqlQuery,
  tenant: Pick<Tenant, "userPrefix" | "legacy" | "platform">,
  pulsarUser: string,
  enqueue?: (job: BackgroundJob) => Promise<unknown>,
): Promise<{ deleted: boolean; emptied: boolean }> {
  const id = leaverId(tenant, pulsarUser);
  const found = (await query(`SELECT 1 FROM "user" WHERE id = $1`, [id])) as unknown[];
  if (found.length === 0) {
    // Asked again after a try that stopped half way: the row is gone, what they made is still under the name.
    const made = (await query(`SELECT 1 FROM bots WHERE "userId" = $1 UNION ALL SELECT 1 FROM threads WHERE "userId" = $1 LIMIT 1`, [id])) as unknown[];
    if (made.length) await nameIsFree(query, tenant, pulsarUser);
    return { deleted: false, emptied: false };
  }
  const connected = await dropSignIns(query, id);
  await endPlace(query, id);
  await forgetSender(query, id);
  await query(`DELETE FROM account WHERE "userId" = $1`, [id]);
  const result = await dropUserRow(query, id);
  await nameIsFree(query, tenant, pulsarUser);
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
