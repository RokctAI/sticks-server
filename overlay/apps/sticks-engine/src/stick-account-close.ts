// A Stick that is gone has no open Pulsar account (Ray 2027-01-02: "Even a stateless stick? Board sticks?"). Every Stick
// gets an account (stick-account-ensure.ts), a board member too, who sits for one meeting and is deleted after it
// (boards.ts), and nothing ever switched one off. Sticks go in many ways: after a sitting, when a live lesson or a signup
// ends, by a person's own delete, with their space. So no delete says it itself. This pass, with the 15-minute one, goes
// by what is left: a Pulsar token whose Stick has no row in bots any more. Pulsar switches that account off and keeps it,
// because the trail of what the Stick wrote points to it (core stick_accounts.close_gone); then the token goes here too.
// Until Pulsar has answered the token's row stays, so a failed call is made again on the next pass.
//
// An archived Stick keeps its row in bots, and so its account: brought back, it works as before. Should Pulsar ever have
// switched off a Stick that is there after all, the next pass asks for its account again and it comes back.
import type { AccountCall } from "./stick-account-ensure.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable, pulsarCall, targetForOrg } from "./pulsar-link.js";
import { STICK_TOKENS_TABLE_SQL } from "./stick-pulsar-accounts.js";
import { ensureTenantsTable } from "./tenants.js";

/** Few enough for one call to end in time; what is over goes with the next pass. */
export const CLOSE_AT_ONCE = 50;

// A token can be handed over a moment before its Stick's row is there to see (POST /internal/sticks/:stick/pulsar-token),
// so one that came in the last 15 minutes waits. A database that shows no Stick at all shows too little to go by.
const GONE = `t.updated_at < now() - interval '15 minutes' AND NOT EXISTS (SELECT 1 FROM bots b WHERE b.id = t.stick_id)
  AND EXISTS (SELECT 1 FROM bots)`;

/** Sticks that are gone while their Pulsar token is still kept, oldest first. */
export async function goneWithAccount(query: SqlQuery): Promise<string[]> {
  await ensureTable(query, STICK_TOKENS_TABLE_SQL);
  const rows = (await query(`SELECT t.stick_id FROM sticks_pulsar_tokens t WHERE ${GONE} ORDER BY t.updated_at LIMIT ${CLOSE_AT_ONCE}`, [])) as Array<{ stick_id: string }>;
  return rows.map((r) => r.stick_id);
}

async function dropTokens(query: SqlQuery, sticks: string[]): Promise<void> {
  if (sticks.length) await query(`DELETE FROM sticks_pulsar_tokens t WHERE t.stick_id = ANY($1) AND ${GONE}`, [sticks]);
}

/**
 * Has Pulsar switch off the accounts of Sticks that are gone; answers their ids. With a Stick's row its place is gone too,
 * so each business is asked in turn, and answers only for accounts of its own. A Stick that every business answered about
 * and none knows has no account (any more): its token is dropped as well.
 */
export async function closeGoneAccounts(
  query: SqlQuery,
  secret: string,
  call?: AccountCall,
  log: (msg: string, f: Record<string, unknown>) => void = () => {},
): Promise<string[]> {
  const left = new Set(await goneWithAccount(query));
  if (!left.size) return [];
  const send: AccountCall = call ?? ((target, body) => pulsarCall(target, "/sticks/close", secret, body, 60_000));
  await ensureTenantsTable(query);
  const orgs = (await query(`SELECT org_id FROM sticks_tenants ORDER BY tenant`, [])) as Array<{ org_id: string }>;
  const done: string[] = [];
  let asked = 0;
  let silent = 0;
  for (const { org_id: org } of orgs) {
    if (!left.size) break;
    const target = await targetForOrg(query, org);
    if (!target || !("url" in target)) continue; // no Pulsar on the network, so no account was ever made there
    asked += 1;
    try {
      const answer = await send(target, { sticks: [...left] });
      if (answer.ok !== true || !Array.isArray(answer.closed)) throw new Error(String(answer.reason ?? "unknown"));
      const closed = answer.closed.filter((id): id is string => typeof id === "string" && left.delete(id));
      await dropTokens(query, closed);
      done.push(...closed);
    } catch (error) {
      silent += 1;
      log("closing the accounts of Sticks that are gone failed, tried again at the next pass", { org, error: String(error) });
    }
  }
  if (asked && !silent) await dropTokens(query, [...left]);
  if (done.length) log("switched off the accounts of Sticks that are gone", { sticks: done.length });
  return done;
}
