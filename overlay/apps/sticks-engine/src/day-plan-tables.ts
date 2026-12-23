// The tables of day-plan.ts, on their own so the docker-move tool (sticks-org.ts) loads nothing else of it.
/** One row per owner: which Stick plans their day, once they answered. routine_id: the planner's own morning routine. */
export const DAY_PLAN_OWNERS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_day_plan_owners (
  user_id text PRIMARY KEY,
  bot_id text NOT NULL,
  state text NOT NULL,
  routine_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;
/** One row per plan a Stick wrote, by the message that carries it. asked: the owner asked for it in the chat. */
export const DAY_PLANS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_day_plans (
  message_id text PRIMARY KEY,
  bot_id text NOT NULL,
  user_id text NOT NULL,
  day text NOT NULL,
  asked boolean NOT NULL DEFAULT false,
  decision text,
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz
)`;
