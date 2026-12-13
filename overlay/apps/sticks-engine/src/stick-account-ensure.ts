// Every Stick gets its own Pulsar account (Ray 11-22). Tenant signup makes the first Stick's account and hands the
// token over, but a Stick made any other way had none: the hub's own Sticks (Mandy) never go through signup, so they
// had no Pulsar tools and the morning brief said "Pulsar isn't connected" (Ray, 2026-12-12). This pass asks each
// Stick's own tenant Pulsar (pulsar-link, network listener) for the account of any Stick the engine holds no token
// for, and keeps the token. Runs with the 15-minute pass; a refusal is logged and tried again next pass.
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable, pulsarCall, targetForOrg, type PulsarTarget } from "./pulsar-link.js";
import { saveStickToken, STICK_TOKENS_TABLE_SQL } from "./stick-pulsar-accounts.js";

export type AccountCall = (target: PulsarTarget, body: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Sticks with no Pulsar token yet, with their organization. */
export async function sticksWithoutAccount(query: SqlQuery): Promise<Array<{ id: string; name: string; org: string }>> {
  await ensureTable(query, STICK_TOKENS_TABLE_SQL);
  return (await query(
    `SELECT b.id, b.name, s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId"
      LEFT JOIN sticks_pulsar_tokens t ON t.stick_id = b.id
      WHERE b."archivedAt" IS NULL AND t.stick_id IS NULL ORDER BY b."createdAt" ASC`,
    [],
  )) as Array<{ id: string; name: string; org: string }>;
}

/** Gives each Stick without a token its account; answers the ids that got one. */
export async function ensureStickAccounts(query: SqlQuery, secret: string, call?: AccountCall, log: (msg: string, f: Record<string, unknown>) => void = () => {}): Promise<string[]> {
  const send: AccountCall = call ?? ((target, body) => pulsarCall(target, "/sticks/account", secret, body, 15_000));
  const done: string[] = [];
  for (const stick of await sticksWithoutAccount(query)) {
    const target = await targetForOrg(query, stick.org);
    if (!target || !("url" in target)) continue; // no tenant Pulsar on the network: nothing to ask
    try {
      const answer = await send(target, { stick: stick.id, name: stick.name });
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

/** The sign-in emails of each organization's people, for the Sticks that already hold a Pulsar token. */
export async function sticksWithDirectors(query: SqlQuery): Promise<Array<{ id: string; org: string; people: string[] }>> {
  await ensureTable(query, STICK_TOKENS_TABLE_SQL);
  const rows = (await query(
    `SELECT b.id, s."organizationId" AS org,
            COALESCE(array_agg(DISTINCT lower(u.email)) FILTER (WHERE u.email IS NOT NULL), '{}') AS people
       FROM bots b JOIN spaces s ON s.id = b."spaceId" JOIN sticks_pulsar_tokens t ON t.stick_id = b.id
       LEFT JOIN member m ON m."organizationId" = s."organizationId" LEFT JOIN "user" u ON u.id = m."userId"
      WHERE b."archivedAt" IS NULL GROUP BY b.id, s."organizationId"`,
    [],
  )) as Array<{ id: string; org: string; people: string[] | null }>;
  return rows.map((r) => ({ id: r.id, org: r.org, people: r.people ?? [] }));
}

/**
 * The people of a Stick's organization may direct it (Ray, 2026-12-13). An account made by the pass above had no
 * directors, so Pulsar refused every person's ask ("may not direct") and the Stick could read nothing about the
 * business. Pulsar only adds people (/sticks/directors), never removes, so a tenant admin's own list is kept.
 */
export async function syncStickDirectors(query: SqlQuery, secret: string, call?: AccountCall, log: (msg: string, f: Record<string, unknown>) => void = () => {}): Promise<string[]> {
  const send: AccountCall = call ?? ((target, body) => pulsarCall(target, "/sticks/directors", secret, body, 15_000));
  const done: string[] = [];
  for (const stick of await sticksWithDirectors(query)) {
    if (!stick.people.length) continue;
    const target = await targetForOrg(query, stick.org);
    if (!target || !("url" in target)) continue;
    try {
      const answer = await send(target, { stick: stick.id, directors: stick.people });
      if (answer.ok === true) done.push(stick.id);
      else log("stick directors not set", { stick: stick.id, reason: answer.reason ?? "unknown" });
    } catch (error) {
      log("stick directors call failed", { stick: stick.id, error: String(error) });
    }
  }
  return done;
}
