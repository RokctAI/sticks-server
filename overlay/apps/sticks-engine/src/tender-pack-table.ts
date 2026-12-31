// The tables of tender-pack.ts, on their own so the docker-move tool (sticks-org.ts) loads nothing else of it.

/** One row for a tender or grant a business bids for: its checklist, with the file and page each line came from. */
export const TENDER_PACKS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_tender_packs (
  org_id text NOT NULL,
  kind text NOT NULL,
  slug text NOT NULL,
  checklist jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, kind, slug)
)`;

/** What the last pack of a bid still missed. Beside the table, which stands on servers from before it. */
export const TENDER_PACKS_OPEN_SQL = `ALTER TABLE sticks_tender_packs ADD COLUMN IF NOT EXISTS open jsonb`;

/** One row for a business: what its owner said in a chat for the forms of a bid, where its records have nothing. */
export const BID_FACTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_bid_facts (
  org_id text PRIMARY KEY,
  facts jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;
