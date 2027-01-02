// The engine's own rows for one tenant, carried with a docker move (sticks-org export/import; Paramount thread).
// The upstream rows move through org-move.ts by foreign key; the engine's sticks_* tables have no foreign keys, so
// each is picked here by the tenant's organization: its sticks_tenants row, its Sticks' Pulsar tokens, what
// their owner lets them open, which mailboxes they may check, whose yes their offered routines run on, which regular work the engine gave them once, which chiefs of staff had Everyday, whether their owner wants the brief this weekend, the weather in it and its town, the checklists of its bids and what its owner said for their forms, which emails they wait for, their code jobs, the stories of its news site, which run a run came from, keep-going switches and credit pauses (by bot), the good jobs and v2 looks of its Sticks, its record cards (by thread), its guest marks (by user), which names a deleted account had, whether its other people are asked how a Stick did, and what it was told of its rooms.
// Stick Pulsar tokens are sealed with the docker's engine secret, which differs per docker. Export opens them and
// seals them again with a one-off move key (a file the move runner makes and gives to both sides, then deletes);
// import opens them with that key and seals them with the target engine secret, so no token needs rotating.
// Without a move key the tokens are left out (counted as skipped) and must be rotated after the move.
// space_keys (upstream's per-space content keys) has no foreign key to spaces, so org-move.ts does not see it; it
// is picked here. With a move key and the docker's content_key it is re-wrapped for the target (content-rewrap.ts);
// without a move key it is copied as it is, which is readable only when both dockers have the same content_key.
import { seal, unseal } from "./stick-pulsar-accounts.js";
import { rewrapForMove, rewrapFromMove, MOVE_KEY_ID, type SpaceKeyRow } from "./content-rewrap.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export type EngineRows = Record<string, Array<Record<string, unknown>>>;

const BOTS = `SELECT b.id FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE s."organizationId" = $1`;
const SPACES = `SELECT id FROM spaces WHERE "organizationId" = $1`;
const THREADS = `SELECT t.id FROM threads t JOIN spaces s ON s.id = t."spaceId" WHERE s."organizationId" = $1`;
const USERS = `SELECT "userId" FROM member WHERE "organizationId" = $1`;

/** Table, key columns, and the rows of one organization. Tables that do not exist yet are skipped. */
export const PICKS: Array<{ table: string; keys: string[]; where: string }> = [
  { table: "space_keys", keys: ["id"], where: `"spaceId" IN (SELECT id FROM spaces WHERE "organizationId" = $1)` },
  { table: "sticks_tenants", keys: ["tenant"], where: `org_id = $1` },
  { table: "sticks_pulsar_tokens", keys: ["stick_id"], where: `stick_id IN (${BOTS})` },
  { table: "sticks_connect_card", keys: ["id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_code_jobs", keys: ["id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_business_template", keys: ["space_id"], where: `space_id IN (${SPACES})` },
  { table: "sticks_story_sites", keys: ["space_id", "repo"], where: `space_id IN (${SPACES})` },
  { table: "sticks_stories", keys: ["id"], where: `space_id IN (${SPACES})` },
  { table: "sticks_record_access", keys: ["bot_id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_mailbox_check", keys: ["bot_id", "user_id", "app"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_offered_routines", keys: ["routine_id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_given_routines", keys: ["bot_id", "name"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_chief_models", keys: ["bot_id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_weekend_brief", keys: ["bot_id", "weekend"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_brief_weather", keys: ["bot_id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_weather_town", keys: ["org_id"], where: `org_id = $1` },
  { table: "sticks_tender_packs", keys: ["org_id", "kind", "slug"], where: `org_id = $1` },
  { table: "sticks_bid_facts", keys: ["org_id"], where: `org_id = $1` },
  { table: "sticks_mail_tracking", keys: ["id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_mail_looks", keys: ["user_id", "app"], where: `user_id IN (${USERS}) OR user_id = $1` },
  { table: "sticks_run_from", keys: ["run_id"], where: `run_id IN (SELECT r.id FROM runs r JOIN spaces s ON s.id = r."spaceId" WHERE s."organizationId" = $1)` },
  { table: "sticks_wake_cards", keys: ["run_id", "message_id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_keep_going", keys: ["bot_id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_credit_paused", keys: ["bot_id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_record_requests", keys: ["request_id"], where: `thread_id IN (${THREADS})` },
  { table: "sticks_v2_jobs", keys: ["job_id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_v2_looks", keys: ["bot_id"], where: `bot_id IN (${BOTS})` },
  // Its owner's own times and its Sticks' sent emails (own-times.ts).
  { table: "sticks_own_times", keys: ["org_id"], where: `org_id = $1` },
  { table: "sticks_sent_mail", keys: ["id"], where: `bot_id IN (${BOTS})` },
  { table: "sticks_former_people", keys: ["first_id"], where: `EXISTS (SELECT 1 FROM sticks_tenants t WHERE t.org_id = $1 AND starts_with(first_id, t.user_prefix || '/'))` },
  { table: "sticks_guest", keys: ["user_id"], where: `user_id IN (${USERS})` },
  { table: "sticks_job_feedback_staff", keys: ["org_id"], where: `org_id = $1` },
  { table: "sticks_room_calls", keys: ["org_id", "call"], where: `org_id = $1` },
  { table: "sticks_room_jobs", keys: ["org_id", "job"], where: `org_id = $1` },
  { table: "sticks_room_job_runs", keys: ["run_id"], where: `org_id = $1` },
];

async function tableExists(query: SqlQuery, table: string): Promise<boolean> {
  const rows = (await query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [table])) as Array<{ ok: boolean }>;
  return rows[0]?.ok === true;
}

export async function exportEngineRows(
  query: SqlQuery,
  orgId: string,
  keys: { engineSecret?: string; moveKey?: string; contentKey?: string },
): Promise<{ rows: EngineRows; skippedTokens: number; spaceKeysRewrapped: boolean }> {
  const rows: EngineRows = {};
  let skippedTokens = 0;
  for (const p of PICKS) {
    if (!(await tableExists(query, p.table))) continue;
    let list = (await query(`SELECT * FROM ${p.table} WHERE ${p.where}`, [orgId])) as Array<Record<string, unknown>>;
    if (p.table === "space_keys" && keys.moveKey) {
      const { contentKey, moveKey } = keys;
      if (!contentKey) throw new Error("re-wrapping space keys needs this docker's content_key");
      list = list.map((r) => rewrapForMove(r as SpaceKeyRow, contentKey, moveKey));
    }
    if (p.table === "sticks_pulsar_tokens") {
      const { engineSecret, moveKey } = keys;
      if (!engineSecret || !moveKey) {
        skippedTokens = list.length;
        list = [];
      } else {
        list = list.map((r) => ({ ...r, sealed: seal(unseal(String(r.sealed), engineSecret), moveKey) }));
      }
    }
    for (const r of list) for (const [k, v] of Object.entries(r)) if (v instanceof Date) r[k] = v.toISOString();
    rows[p.table] = list;
  }
  return { rows, skippedTokens, spaceKeysRewrapped: Boolean(keys.moveKey) };
}

/** Adds the rows; rows already there are left alone, so running it twice changes nothing. */
export async function importEngineRows(
  query: SqlQuery,
  rows: EngineRows | undefined,
  keys: { engineSecret?: string; moveKey?: string; contentKey?: string },
  ensureTables: Record<string, string>,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const p of PICKS) {
    const list = rows?.[p.table];
    if (!list?.length) continue;
    const ddl = ensureTables[p.table];
    if (ddl) await query(ddl, []);
    const { engineSecret, moveKey } = keys;
    if (p.table === "sticks_pulsar_tokens" && (!engineSecret || !moveKey))
      throw new Error("the file carries Stick tokens: import needs the same move key and this docker's engine secret");
    let added = 0;
    for (const raw of list) {
      let r = p.table === "sticks_pulsar_tokens" ? { ...raw, sealed: seal(unseal(String(raw.sealed), moveKey!), engineSecret!) } : raw;
      // A tenant row from an engine before user prefixes (tenants.ts): its users' ids start with its name.
      if (p.table === "sticks_tenants" && (raw.user_prefix === undefined || raw.user_prefix === null)) r = { ...r, user_prefix: raw.tenant };
      if (p.table === "space_keys" && raw.masterKeyId === MOVE_KEY_ID) {
        if (!moveKey || !keys.contentKey) throw new Error("the file carries re-wrapped space keys: import needs the same move key and this docker's content_key");
        r = rewrapFromMove(raw as SpaceKeyRow, keys.contentKey, moveKey);
      }
      const cols = Object.keys(r);
      const values = cols.map((c) => (r[c] !== null && typeof r[c] === "object" ? JSON.stringify(r[c]) : r[c]));
      const res = (await query(
        `INSERT INTO ${p.table} (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})
         ON CONFLICT (${p.keys.map((k) => `"${k}"`).join(", ")}) DO NOTHING RETURNING 1`,
        values,
      )) as unknown[];
      added += res.length;
    }
    counts[p.table] = added;
  }
  return counts;
}
