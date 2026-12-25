// Ray 2026-12-24: "We have two sticks called ethan", one in the hub's team and one in a business; "The business one" gets
// a new name. Names were picked without looking who had them (stick-names.ts looks now). Done once: later the owner may
// call any Stick Ethan. Only the name changes, so its chats and work stay; it is still a man.
import type { SqlQuery } from "./plugin-draft-store.js";
import { HUB_TEAM_SPACE_TABLE_SQL } from "./hub-team.js";
import { ensureTable } from "./pulsar-link.js";
import { genderIn, takeName } from "./stick-names.js";

export const NAME_CHANGES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_name_changes (
  bot_id text PRIMARY KEY,
  was text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
)`;
const TWICE = "Ethan";
/** Sticks made from here on get a name of their own; one called Ethan after this day is somebody's own choice. */
const UNTIL = "2026-12-25T00:00:00Z";

type Row = { id: string; userId: string; description: string | null; instructions: string | null };

/** The text with a whole-word name replaced. */
export const withName = (text: string, was: string, now: string): string => text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${was}(?![\\p{L}\\p{N}])`, "gu"), () => now);

/** Answers the ids that got a new name. */
export async function renameSecondEthan(query: SqlQuery): Promise<string[]> {
  await ensureTable(query, HUB_TEAM_SPACE_TABLE_SQL);
  await ensureTable(query, NAME_CHANGES_TABLE_SQL);
  const rows = (await query(
    `SELECT b.id, b."userId", b.description, b.instructions FROM bots b JOIN spaces s ON s.id = b."spaceId" JOIN sticks_hub_team_space h ON h.space_id <> b."spaceId"
      WHERE b.name = $1 AND b."archivedAt" IS NULL AND b."createdAt" < $2::timestamptz
        AND EXISTS (SELECT 1 FROM bots t WHERE t."spaceId" = h.space_id AND t.name = $1 AND t."archivedAt" IS NULL)
        AND (s."organizationId" = h.org_id OR EXISTS (SELECT 1 FROM space_members a JOIN space_members c ON c."userId" = a."userId" WHERE a."spaceId" = h.space_id AND c."spaceId" = b."spaceId"))
        AND NOT EXISTS (SELECT 1 FROM sticks_name_changes)`,
    [TWICE, UNTIL],
  )) as Row[];
  const done: string[] = [];
  for (const row of rows) {
    const name = await takeName(query, row.userId, genderIn(row.description) ?? "man");
    const changed = (await query(`UPDATE bots SET name = $2, instructions = $3, "updatedAt" = now() WHERE id = $1 AND name = $4 AND instructions = $5 RETURNING id`, [
      row.id,
      name,
      withName(row.instructions ?? "", TWICE, name),
      TWICE,
      row.instructions,
    ])) as unknown[];
    if (!changed.length) continue;
    await query(`INSERT INTO sticks_name_changes (bot_id, was) VALUES ($1, $2) ON CONFLICT (bot_id) DO NOTHING`, [row.id, TWICE]);
    // Its memory opens with its name.
    await query(`UPDATE memory_documents SET content = '# ' || $2::text || substr(content, $3::int) WHERE "botId" = $1 AND path = 'MEMORY.md' AND content LIKE '# ' || $4::text || E'\\n%'`, [
      row.id,
      name,
      3 + TWICE.length,
      TWICE,
    ]);
    done.push(row.id);
  }
  return done;
}
