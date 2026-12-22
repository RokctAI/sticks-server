// The tables of record-access.ts, on their own so the docker-move tool (sticks-org.ts) loads nothing else of it.
/** When the owner's approval was first switched on; a Stick made before it keeps what it opens today. */
export const ACCESS_START_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_record_access_start (
  one boolean PRIMARY KEY DEFAULT true CHECK (one),
  since timestamp(3) NOT NULL
)`;
export const ACCESS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_record_access (
  bot_id text PRIMARY KEY,
  granted jsonb NOT NULL DEFAULT '{}'::jsonb,
  approved_by text,
  approved_at timestamptz,
  declined jsonb NOT NULL DEFAULT '{}'::jsonb,
  declined_at timestamptz,
  wanted jsonb NOT NULL DEFAULT '{}'::jsonb,
  asked jsonb,
  run_id text,
  message_id text,
  synced jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
)`;
