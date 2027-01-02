// Every Stick gets its own Pulsar account (Ray 11-22). Tenant signup makes the first Stick's account and hands the
// token over, but a Stick made any other way had none: the hub's own Sticks (Mandy) never go through signup, so they
// had no Pulsar tools and the morning brief said "Pulsar isn't connected" (Ray, 2026-12-12). This pass asks each
// Stick's own tenant Pulsar (pulsar-link, network listener) for the account of any Stick the engine holds no token
// for, and keeps the token. Runs with the 15-minute pass; a refusal is logged and tried again next pass.
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable, pulsarCall, targetForOrg, type PulsarTarget } from "./pulsar-link.js";
import { ASSIGNMENTS_TABLE_SQL } from "./assigned-people.js";
import { pulsarNameSql, sendableName } from "./asker.js";
import { OWNER_PA_SPAWN_PREFIX } from "./owner-pa.js";
import { saveStickToken, STICK_TOKENS_TABLE_SQL } from "./stick-pulsar-accounts.js";
import { ensureTenantsTable } from "./tenants.js";
import { notPrivateSql } from "./private-stick-key.js";

export type AccountCall = (target: PulsarTarget, body: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Sticks with no Pulsar token yet, with their organization. */
export async function sticksWithoutAccount(query: SqlQuery): Promise<Array<{ id: string; name: string; org: string }>> {
  await ensureTable(query, STICK_TOKENS_TABLE_SQL);
  return (await query(
    `SELECT b.id, b.name, s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId"
      LEFT JOIN sticks_pulsar_tokens t ON t.stick_id = b.id
      WHERE b."archivedAt" IS NULL AND t.stick_id IS NULL AND ${notPrivateSql('b."spawnKey"')} ORDER BY b."createdAt" ASC`,
    [],
  )) as Array<{ id: string; name: string; org: string }>;
}

/**
 * Gives each Stick without a token its account; answers the ids that got one. `waits`: whether this Stick's account is
 * made with no business records open until its owner says yes (record-access.ts).
 */
export async function ensureStickAccounts(
  query: SqlQuery,
  secret: string,
  call?: AccountCall,
  log: (msg: string, f: Record<string, unknown>) => void = () => {},
  waits: (stick: string) => Promise<boolean> = async () => false,
): Promise<string[]> {
  const send: AccountCall = call ?? ((target, body) => pulsarCall(target, "/sticks/account", secret, body, 15_000));
  const done: string[] = [];
  for (const stick of await sticksWithoutAccount(query)) {
    const target = await targetForOrg(query, stick.org);
    if (!target || !("url" in target)) continue; // no tenant Pulsar on the network: nothing to ask
    try {
      const answer = await send(target, { stick: stick.id, name: stick.name, ...((await waits(stick.id)) ? { waiting: true } : {}) });
      if (answer.ok === true && typeof answer.user === "string" && typeof answer.token === "string") {
        await saveStickToken(query, stick.id, answer.user, answer.token, secret);
        done.push(stick.id);
      } else {
        log("stick account not made", { stick: stick.id, reason: answer.reason ?? (answer.enabled === false ? "disabled" : "unknown") });
      }
    } catch (error) {
      log("stick account call failed", { stick: stick.id, error: String(error) });
    }
  }
  return done;
}

/**
 * Who may direct each Stick that holds a Pulsar token (Ray's rulings on assigned Sticks, 2026-12-06/11):
 * - the owner's PA (owner-pa.ts): only the owner whose PA it is;
 * - every other Stick: the person who made it, while they are in the organization (somebody who left or deleted their
 *   account is not, agent queue item 1130), the organization's owners and admins, and, for a Stick assigned to a staff
 *   member (assigned-people.ts), that person. Plain staff never direct a Stick that is not theirs.
 * People are named as Pulsar knows them (asker.ts), so the person a Stick names on a call is on its list.
 * Directing never lends rights: Pulsar still checks the Stick's own role on every call.
 */
export async function sticksWithDirectors(query: SqlQuery): Promise<Array<{ id: string; name: string; org: string; people: string[] }>> {
  await ensureTable(query, STICK_TOKENS_TABLE_SQL);
  await ensureTable(query, ASSIGNMENTS_TABLE_SQL);
  await ensureTenantsTable(query);
  const rows = (await query(
    `SELECT b.id, b.name, s."organizationId" AS org,
            array_remove(array_agg(DISTINCT lower(x.name)), NULL) AS people
       FROM bots b JOIN spaces s ON s.id = b."spaceId" JOIN sticks_pulsar_tokens k ON k.stick_id = b.id
       LEFT JOIN sticks_tenants t ON t.org_id = s."organizationId"
       LEFT JOIN LATERAL (
         SELECT ${pulsarNameSql("u", "t")} AS name FROM "user" u WHERE u.id = b."userId"
           AND EXISTS (SELECT 1 FROM member m WHERE m."userId" = u.id AND m."organizationId" = s."organizationId")
         UNION SELECT ${pulsarNameSql("u", "t")} FROM member m JOIN "user" u ON u.id = m."userId"
           WHERE m."organizationId" = s."organizationId" AND m.role IN ('owner', 'admin')
             AND COALESCE(b."spawnKey", '') NOT LIKE '${OWNER_PA_SPAWN_PREFIX}%'
         UNION SELECT a.person FROM sticks_assignments a WHERE a.bot_id = b.id
       ) x ON true
      WHERE b."archivedAt" IS NULL GROUP BY b.id, s."organizationId"`,
    [],
  )) as Array<{ id: string; name: string; org: string; people: string[] | null }>;
  return rows.map((r) => ({ id: r.id, name: r.name, org: r.org, people: (r.people ?? []).filter((p) => sendableName(p)) }));
}

/**
 * The right people may direct each Stick (Ray, 2026-12-13; who: sticksWithDirectors). An account made by the pass above had no
 * directors, so Pulsar refused every person's ask ("may not direct") and the Stick could read nothing about the
 * business. Pulsar only adds people (/sticks/directors), never removes, so a tenant admin's own list is kept.
 * The Stick's name goes along: its account takes it, so a renamed Stick doesn't sign records with its old name. A
 * Pulsar that doesn't know about names yet leaves it out.
 */
export async function syncStickDirectors(query: SqlQuery, secret: string, call?: AccountCall, log: (msg: string, f: Record<string, unknown>) => void = () => {}): Promise<string[]> {
  const send: AccountCall = call ?? ((target, body) => pulsarCall(target, "/sticks/directors", secret, body, 15_000));
  const done: string[] = [];
  for (const stick of await sticksWithDirectors(query)) {
    if (!stick.people.length) continue;
    const target = await targetForOrg(query, stick.org);
    if (!target || !("url" in target)) continue;
    try {
      const answer = await send(target, { stick: stick.id, name: stick.name, directors: stick.people });
      if (answer.ok === true) done.push(stick.id);
      else log("stick directors not set", { stick: stick.id, reason: answer.reason ?? "unknown" });
    } catch (error) {
      log("stick directors call failed", { stick: stick.id, error: String(error) });
    }
  }
  return done;
}
