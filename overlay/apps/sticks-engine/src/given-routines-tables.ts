// The table of given-routines.ts, on its own so the docker-move tool (sticks-org.ts) loads nothing else of it.

/**
 * What the engine gave a Stick, once ever. `name` is the name it was given under, whatever it is called today. Without a
 * routine: the Stick that led before it had it taken off, so this one was never given it. `stood_down`: stopped by the
 * engine, because another Stick leads the team now. `cron` and `timezone`: the schedule the engine last gave it, to tell
 * it from one somebody picked; empty for work from before that was written down.
 */
export const GIVEN_ROUTINES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_given_routines (
  bot_id text NOT NULL,
  name text NOT NULL,
  routine_id text,
  given_at timestamptz NOT NULL DEFAULT now(),
  stood_down boolean NOT NULL DEFAULT false,
  cron text,
  timezone text,
  PRIMARY KEY (bot_id, name)
)`;
