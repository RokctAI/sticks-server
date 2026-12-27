// The table of chief-model.ts, on its own so the docker-move tool (sticks-org.ts) loads nothing else of it.

/** Which chiefs had their model looked at, once ever. `model`: the one they were given; null: they had one of their own. */
export const CHIEF_MODELS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_chief_models (
  bot_id text PRIMARY KEY,
  model text,
  given_at timestamptz NOT NULL DEFAULT now()
)`;
