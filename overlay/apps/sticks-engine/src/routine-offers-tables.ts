// The tables of routine-offers.ts, on their own so mailbox-check.ts and the docker-move tool (sticks-org.ts) load nothing
// else of it. A row is one owner's: their app, their offer, their routine (agent queue item 827).
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

/** What each owner had connected at the last look. Before item 827 a row was of the space; those go, and the next look is a first one. */
export const APP_CONNECTIONS_TABLE_SQL = `DO $$ BEGIN
  CREATE TABLE IF NOT EXISTS sticks_app_connections (
    space_id text NOT NULL,
    user_id text NOT NULL,
    app text NOT NULL,
    connected boolean NOT NULL,
    due boolean NOT NULL DEFAULT false,
    asked_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (space_id, user_id, app)
  );
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'sticks_app_connections' AND column_name = 'user_id') THEN
    DELETE FROM sticks_app_connections;
    ALTER TABLE sticks_app_connections ADD COLUMN user_id text NOT NULL;
    ALTER TABLE sticks_app_connections DROP CONSTRAINT IF EXISTS sticks_app_connections_pkey;
    ALTER TABLE sticks_app_connections ADD PRIMARY KEY (space_id, user_id, app);
  END IF;
END $$`;

/** The cards. An offer from before item 827 was made on the apps of the Stick's own user, so it is that person's. */
export const ROUTINE_OFFERS_TABLE_SQL = `DO $$ BEGIN
  CREATE TABLE IF NOT EXISTS sticks_routine_offers (
    id text PRIMARY KEY,
    bot_id text NOT NULL,
    user_id text NOT NULL,
    app text NOT NULL,
    jobs jsonb NOT NULL,
    timezone text NOT NULL,
    decision text,
    created_at timestamptz NOT NULL DEFAULT now(),
    answered_at timestamptz
  );
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'sticks_routine_offers' AND column_name = 'user_id') THEN
    ALTER TABLE sticks_routine_offers ADD COLUMN user_id text;
    UPDATE sticks_routine_offers o SET user_id = b."userId" FROM bots b WHERE b.id = o.bot_id;
    DELETE FROM sticks_routine_offers WHERE user_id IS NULL;
    ALTER TABLE sticks_routine_offers ALTER COLUMN user_id SET NOT NULL;
  END IF;
END $$`;

/** The owner who pressed Start on a routine, and the words they said yes to. */
export const OFFERED_ROUTINES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_offered_routines (
  routine_id text PRIMARY KEY,
  bot_id text NOT NULL,
  user_id text NOT NULL,
  prompt text NOT NULL
)`;

/**
 * Whose yes a routine runs on, while it still says what they said yes to. Anybody who may talk to the Stick can have its
 * routines reworded, and that must never open the owner's apps for other work: reworded, it is a routine like any other.
 */
export async function startedBy(query: SqlQuery, routineId: string): Promise<string | undefined> {
  await ensureTable(query, OFFERED_ROUTINES_TABLE_SQL);
  const rows = (await query(
    `SELECT o.user_id FROM sticks_offered_routines o JOIN routines r ON r.id = o.routine_id AND r."botId" = o.bot_id AND r.prompt = o.prompt WHERE o.routine_id = $1`,
    [routineId],
  )) as Array<{ user_id: string }>;
  return rows[0]?.user_id;
}
