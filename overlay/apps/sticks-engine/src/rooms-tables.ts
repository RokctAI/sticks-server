// The table of rooms.ts, on its own so that sticks-org can carry it without the engine.
/** What was done for each of Pulsar's calls, so the same call twice does one thing. */
export const ROOM_CALLS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_room_calls (
  org_id text NOT NULL,
  call text NOT NULL,
  bot_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, call)
)`;
