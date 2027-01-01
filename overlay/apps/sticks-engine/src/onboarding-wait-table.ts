// Which businesses were told that their meetings wait for the plan (onboarding-gate.ts, first-hello.ts).
export const ONBOARDING_WAIT_SQL = `CREATE TABLE IF NOT EXISTS sticks_onboarding_wait (
  space_id text PRIMARY KEY,
  noted_at timestamptz NOT NULL DEFAULT now()
)`;
/** Which wording a business was told. The first one sent every owner to a chat that some businesses never had. */
export const ONBOARDING_WAIT_WORDS_SQL = `ALTER TABLE sticks_onboarding_wait ADD COLUMN IF NOT EXISTS words int NOT NULL DEFAULT 1`;
export const ONBOARDING_WAIT_WORDS = 2;
