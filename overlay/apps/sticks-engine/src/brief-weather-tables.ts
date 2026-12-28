// The tables of brief-weather.ts, on their own so the docker-move tool (sticks-org.ts) loads nothing else of it.

export const BRIEF_WEATHER_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_brief_weather (
  bot_id text PRIMARY KEY,
  choice text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

/** One row for a business: the town its owner named (null: the one in its company address), and the brief that asked for it. */
export const WEATHER_TOWN_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_weather_town (
  org_id text PRIMARY KEY,
  town text,
  asked_run text,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;
