// Delete account (Ray 2026-12-12; app stores require it). The person's Pulsar site deletes the Pulsar account and
// posts {site, user} here with its caller key or the engine secret, so the engine drops what it holds for them:
// sessions, org and space memberships, the guest and platform administrator markers, sign-in accounts and the user
// row. Where other engine rows still point at the user row, it is emptied instead (no email, name "Deleted"), so
// nothing is orphaned.
// The hub admin is never deleted (Ray 2026-12-12).
import type { SqlQuery } from "./plugin-draft-store.js";
import { engineUserId, type Tenant } from "./tenants.js";

export class AccountDeleteRefused extends Error {}

export async function deleteEngineAccount(
  query: SqlQuery,
  tenant: Pick<Tenant, "userPrefix" | "legacy" | "platform">,
  pulsarUser: string,
): Promise<{ deleted: boolean; emptied: boolean }> {
  if (!pulsarUser || pulsarUser.includes("/")) throw new AccountDeleteRefused("bad user");
  if (tenant.platform && pulsarUser === "Administrator") throw new AccountDeleteRefused("hub_admin_cannot_delete");
  const id = engineUserId(tenant, pulsarUser);
  const found = (await query(`SELECT 1 FROM "user" WHERE id = $1`, [id])) as unknown[];
  if (found.length === 0) return { deleted: false, emptied: false };
  await query(`DELETE FROM session WHERE "userId" = $1`, [id]);
  await query(`DELETE FROM member WHERE "userId" = $1`, [id]);
  await query(`DELETE FROM space_members WHERE "userId" = $1`, [id]);
  await query(`DELETE FROM sticks_guest WHERE user_id = $1`, [id]);
  await query(`DELETE FROM sticks_platform_caller WHERE user_id = $1`, [id]);
  await query(`DELETE FROM account WHERE "userId" = $1`, [id]);
  try {
    await query(`DELETE FROM "user" WHERE id = $1`, [id]);
    return { deleted: true, emptied: false };
  } catch {
    // Other rows (chats, Sticks the person made) still name this user: keep the row, empty what identifies them.
    await query(`UPDATE "user" SET name = 'Deleted', email = $2, image = NULL, "updatedAt" = now() WHERE id = $1`,
      [id, `deleted-${id.replace(/[^A-Za-z0-9._-]/g, "-")}@deleted.sticks.invalid`]);
    return { deleted: false, emptied: true };
  }
}
