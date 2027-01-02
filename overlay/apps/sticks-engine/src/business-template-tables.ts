// The template a business runs on (business-template.ts). Apart from the code that sets one up, so that what the engine
// gives every chief of staff can ask here without going round in a circle.
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

/** template: the id, or '' when the owner said that they have a business already. ready_at: when its team was made. */
export const BUSINESS_TEMPLATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_business_template (
  space_id text PRIMARY KEY,
  template text NOT NULL,
  chosen_at timestamptz NOT NULL DEFAULT now(),
  ready_at timestamptz
)`;

/**
 * The businesses that were started from a template. Their chief of staff plans on Monday and reports on Friday. What every
 * other business gets besides (a brief each morning, the review of goals, the market check, the advisory board's weekly
 * sitting) is left out there: on a small plan that alone is more than a month's credits, and the template says what its
 * plan gets made (queue items 1314 and 1333). The chief can still call a board when something big comes up.
 */
export async function templateSpaces(query: SqlQuery): Promise<ReadonlySet<string>> {
  await ensureTable(query, BUSINESS_TEMPLATE_TABLE_SQL);
  const rows = (await query(`SELECT space_id FROM sticks_business_template WHERE ready_at IS NOT NULL`, [])) as Array<{ space_id: string }>;
  return new Set(rows.map((r) => r.space_id));
}
