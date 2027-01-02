// sticks-org CLI (Ray 11-22 "Go"): moves one tenant's Rakazo rows between dockers. Run inside the tenant
// service, no engine needed, with the same STICKS_DATABASE_URL (no password) and /run/secrets/db_password the
// engine uses:
//   node sticks-org.mjs export <organizationId> <file.json>
//   node sticks-org.mjs export --site <site> <file.json>   (the tenant whose Pulsar site this is; shared dockers)
//   node sticks-org.mjs export --only-org <file.json>   (the database holds one tenant: export that one)
//   node sticks-org.mjs import <file.json>        (running it twice changes nothing)
//   node sticks-org.mjs rename-tenant <tenant> <new-tenant> <new-site> --backup <file.json> [--check]
//     Renames a tenant in place (tenant-rename.ts): its organization, Sticks, chats, memories and people stay where they
//     are. Drain the engine first; POST /internal/resume afterwards reloads the tenant list. --check only reports.
//     The way back is the same command with the names swapped. The backup holds every row the rename changes.
// Option --move-key <file> on both export and import: a one-off random key file the move runner makes and gives to
// both sides. With it the tenant's Stick Pulsar tokens move too (engine-rows.ts); without it they are skipped and
// must be rotated after the move. The engine's own rows for the tenant always move (engine-rows.ts).
// With --move-key the tenant's space keys are also re-wrapped from this docker's content_key to the target's
// (content-rewrap.ts), so message content stays readable on a docker with another content_key. Stored connection
// secrets (upstream's secret store) are NOT re-encrypted yet: on a docker with another content_key they must be
// entered again. Exit 0 on success, 1 on failure (the reason on stderr, never a secret). Caller: control's move runner.
import { readFileSync, writeFileSync } from "node:fs";
import { createPool } from "../../../packages/db/src/database/client.ts";
import { databaseUrlWithPassword, readSecret, SECRETS_DIR } from "./config.js";
import { exportOrg, importOrg } from "./org-move.js";
import { exportEngineRows, importEngineRows, type EngineRows } from "./engine-rows.js";
import { ensureTenantsTable, FORMER_PEOPLE_TABLE_SQL, TENANTS_TABLE_SQL } from "./tenants.js";
import { renameTenant } from "./tenant-rename.js";
import { V2_JOBS_TABLE_SQL, V2_LOOKS_TABLE_SQL } from "./stick-v2.js";
import { STICK_TOKENS_TABLE_SQL } from "./stick-pulsar-accounts.js";
import { ACCESS_TABLE_SQL } from "./record-access-tables.js";
import { MAIL_LOOKS_TABLE_SQL, MAIL_TRACKING_TABLE_SQL } from "./mail-tracking-tables.js";
import { MAILBOX_CHECK_TABLE_SQL } from "./mailbox-check-tables.js";
import { OFFERED_ROUTINES_TABLE_SQL } from "./routine-offers-tables.js";
import { CHIEF_MODELS_TABLE_SQL } from "./chief-model-tables.js";
import { GIVEN_ROUTINES_TABLE_SQL } from "./given-routines-tables.js";
import { BRIEF_WEATHER_TABLE_SQL, WEATHER_TOWN_TABLE_SQL } from "./brief-weather-tables.js";
import { BID_FACTS_TABLE_SQL, TENDER_PACKS_TABLE_SQL } from "./tender-pack-table.js";
import { WEEKEND_BRIEF_TABLE_SQL } from "./weekend-brief-tables.js";
import { CODE_JOBS_TABLE_SQL } from "./code-jobs-tables.js";
import { BUSINESS_TEMPLATE_TABLE_SQL } from "./business-template-tables.js";
import { STORIES_TABLE_SQL, STORY_SITES_TABLE_SQL } from "./stories-tables.js";
import { CONNECT_CARD_TABLE_SQL } from "./connect-card-tables.js";
import { RUN_FROM_TABLE_SQL } from "./run-from.js";
import { WAKE_CARDS_TABLE_SQL } from "./wakes-tables.js";
import { KEEP_GOING_TABLE_SQL } from "./keep-going.js";
import { CREDIT_PAUSED_TABLE_SQL } from "./pulsar-credits.js";
import { RECORD_REQUESTS_TABLE_SQL } from "./record-requests.js";
import { OWN_TIMES_TABLE_SQL, SENT_MAIL_TABLE_SQL } from "./own-times.js";
import { ROOM_JOB_RUNS_TABLE_SQL, ROOM_JOBS_TABLE_SQL } from "./room-job-credits-tables.js";
import { ROOM_CALLS_TABLE_SQL } from "./rooms-tables.js";
import { JOB_FEEDBACK_STAFF_TABLE_SQL } from "./job-feedback-tables.js";
import { GUEST_TABLE_SQL } from "./pulsar-session.js";

const ENGINE_TABLES: Record<string, string> = {
  sticks_connect_card: CONNECT_CARD_TABLE_SQL,
  sticks_code_jobs: CODE_JOBS_TABLE_SQL,
  sticks_business_template: BUSINESS_TEMPLATE_TABLE_SQL,
  sticks_story_sites: STORY_SITES_TABLE_SQL,
  sticks_stories: STORIES_TABLE_SQL,
  sticks_tenants: TENANTS_TABLE_SQL,
  sticks_pulsar_tokens: STICK_TOKENS_TABLE_SQL,
  sticks_record_access: ACCESS_TABLE_SQL,
  sticks_mailbox_check: MAILBOX_CHECK_TABLE_SQL,
  sticks_offered_routines: OFFERED_ROUTINES_TABLE_SQL,
  sticks_given_routines: GIVEN_ROUTINES_TABLE_SQL,
  sticks_chief_models: CHIEF_MODELS_TABLE_SQL,
  sticks_weekend_brief: WEEKEND_BRIEF_TABLE_SQL,
  sticks_brief_weather: BRIEF_WEATHER_TABLE_SQL,
  sticks_weather_town: WEATHER_TOWN_TABLE_SQL,
  sticks_tender_packs: TENDER_PACKS_TABLE_SQL,
  sticks_bid_facts: BID_FACTS_TABLE_SQL,
  sticks_mail_tracking: MAIL_TRACKING_TABLE_SQL,
  sticks_mail_looks: MAIL_LOOKS_TABLE_SQL,
  sticks_run_from: RUN_FROM_TABLE_SQL,
  sticks_wake_cards: WAKE_CARDS_TABLE_SQL,
  sticks_keep_going: KEEP_GOING_TABLE_SQL,
  sticks_credit_paused: CREDIT_PAUSED_TABLE_SQL,
  sticks_record_requests: RECORD_REQUESTS_TABLE_SQL,
  sticks_v2_jobs: V2_JOBS_TABLE_SQL,
  sticks_v2_looks: V2_LOOKS_TABLE_SQL,
  sticks_own_times: OWN_TIMES_TABLE_SQL,
  sticks_sent_mail: SENT_MAIL_TABLE_SQL,
  sticks_former_people: FORMER_PEOPLE_TABLE_SQL,
  sticks_guest: GUEST_TABLE_SQL,
  sticks_job_feedback_staff: JOB_FEEDBACK_STAFF_TABLE_SQL,
  sticks_room_calls: ROOM_CALLS_TABLE_SQL,
  sticks_room_jobs: ROOM_JOBS_TABLE_SQL,
  sticks_room_job_runs: ROOM_JOB_RUNS_TABLE_SQL,
};

/** Takes `--move-key <file>` out of the arguments. */
function moveKeyFrom(argv: string[]): { rest: string[]; moveKey?: string } {
  const i = argv.indexOf("--move-key");
  if (i < 0) return { rest: argv };
  const file = argv[i + 1];
  if (!file) throw new Error("--move-key needs a file");
  const moveKey = readFileSync(file, "utf8").trim();
  if (moveKey.length < 32) throw new Error("the move key file must hold at least 32 characters");
  return { rest: [...argv.slice(0, i), ...argv.slice(i + 2)], moveKey };
}

function contentKey(dir: string): string | undefined {
  try {
    return readSecret("content_key", dir);
  } catch {
    return undefined;
  }
}

function engineSecret(dir: string): string | undefined {
  try {
    return readSecret("engine_secret", dir);
  } catch {
    return undefined;
  }
}

async function main(args: string[]): Promise<number> {
  const { rest: argv, moveKey } = moveKeyFrom(args);
  const [cmd, a, b, c] = argv;
  const base = process.env.STICKS_DATABASE_URL?.trim();
  if (!base) throw new Error("STICKS_DATABASE_URL is required");
  const dir = process.env.STICKS_SECRETS_DIR ?? SECRETS_DIR;
  const pool = createPool(databaseUrlWithPassword(base, readSecret("db_password", dir)), { poolMax: 1 });
  const client = await pool.connect();
  const query = async (text: string, values: unknown[] = []) => (await client.query(text, values)).rows as unknown[];
  const exportTo = async (org: string, file: string): Promise<number> => {
    const data = await exportOrg(query, org);
    const engine = await exportEngineRows(query, org, { engineSecret: engineSecret(dir), moveKey, contentKey: contentKey(dir) });
    writeFileSync(file, JSON.stringify({ ...data, engine: engine.rows }), { mode: 0o600 });
    console.log(JSON.stringify({
      exported: Object.fromEntries(Object.entries(data.tables).map(([t, r]) => [t, r.length])),
      engine: Object.fromEntries(Object.entries(engine.rows).map(([t, r]) => [t, r.length])),
      skipped_stick_tokens: engine.skippedTokens,
      space_keys_rewrapped: engine.spaceKeysRewrapped,
    }));
    return 0;
  };
  try {
    if (cmd === "rename-tenant") {
      const flags = argv.slice(1);
      const check = flags.includes("--check");
      const at = flags.indexOf("--backup");
      const backupFile = at >= 0 ? flags[at + 1] : undefined;
      const names = flags.filter((f, i) => f !== "--check" && f !== "--backup" && (at < 0 || i !== at + 1));
      if (names.length !== 3 || (!check && !backupFile)) {
        console.error("usage: sticks-org rename-tenant <tenant> <new-tenant> <new-site> --backup <file.json> [--check]");
        return 1;
      }
      const report = await renameTenant(query, { from: names[0], to: names[1], site: names[2] }, {
        check,
        writeBackup: backupFile ? (json) => writeFileSync(backupFile, json, { mode: 0o600, flag: "wx" }) : undefined,
      });
      console.log(JSON.stringify(report));
      return 0;
    }
    if (cmd === "export" && a === "--site" && b && c) {
      await query(TENANTS_TABLE_SQL);
      const rows = (await query(`SELECT org_id FROM sticks_tenants WHERE site = $1`, [b])) as Array<{ org_id: string }>;
      if (!rows[0]) throw new Error("no tenant with that site in this engine");
      return await exportTo(rows[0].org_id, c);
    }
    if (cmd === "export" && a && b) {
      let org = a;
      if (a === "--only-org") {
        const orgs = (await query(`SELECT id FROM organization`)) as Array<{ id: string }>;
        if (orgs.length !== 1) throw new Error(`--only-org needs exactly one organization; found ${orgs.length}`);
        org = orgs[0]!.id;
      }
      return await exportTo(org, b);
    }
    if (cmd === "import" && a) {
      await query("BEGIN");
      try {
        const data = JSON.parse(readFileSync(a, "utf8")) as Parameters<typeof importOrg>[1] & { engine?: EngineRows };
        const counts = await importOrg(query, data);
        await ensureTenantsTable(query); // the tenant row carries its user prefix and platform flag
        const engine = await importEngineRows(query, data.engine, { engineSecret: engineSecret(dir), moveKey, contentKey: contentKey(dir) }, ENGINE_TABLES);
        await query("COMMIT");
        console.log(JSON.stringify({ imported: counts, engine }));
        return 0;
      } catch (error) {
        await query("ROLLBACK");
        throw error;
      }
    }
    console.error("usage: sticks-org export <organizationId>|--site <site>|--only-org <file.json> | import <file.json> [--move-key <file>] | rename-tenant <tenant> <new-tenant> <new-site> --backup <file.json> [--check]");
    return 1;
  } finally {
    client.release();
    await pool.end();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : "failed");
    process.exit(1);
  },
);
