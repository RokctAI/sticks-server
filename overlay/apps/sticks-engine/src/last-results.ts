// What each resting Stick finished last, for the home of the Sticks app (Ray 2026-12-24: "Yes, build it"; agent queue item
// 886). GET /internal/last-results answers the signed-in person, for the Sticks they see in the spaces they are in.
//
// Three kinds, the newest counts:
//  - "job":   a job on the team board that is done or waits in "For your review". `text` is its title.
//  - "timed": timed work that used tools; `text` is the name the owner gave it. A look that found nothing to do is no result.
//  - "chat":  something this person asked that the Stick did with tools. `text` is empty: the app shows the start of the
//             reply, which it has already.
// `failed` says that the newest piece of work stopped on an error and nothing in that chat went well since. `text` is then
// the job it was for, or empty when that isn't certain.
//
// Who sees what: the board belongs to everybody in the space, as the board itself does. Chats and timed work show only to
// the person they belong to. A staff member sees only the Sticks assigned to them (patch 0049). No model is asked, so it
// costs no credits, and nothing is stored.
import { ASSIGNMENTS_TABLE_SQL } from "./assigned-people.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { notPrivateSql } from "./private-stick-key.js";

export type LastResult = { id: string; kind: "job" | "timed" | "chat"; text: string; at: string; failed: boolean };

const MOST_LETTERS = 160;
const USED_TOOLS = `EXISTS (SELECT 1 FROM messages m WHERE m."runId" = r.id AND m.role = 'bot' AND jsonb_path_exists(m.blocks, '$[*] ? (@.kind == "steps")'))`;

const RESULTS_SQL = `WITH mine AS (
  SELECT b.id FROM bots b JOIN space_members s ON s."spaceId" = b."spaceId" AND s."userId" = $1
   WHERE b."archivedAt" IS NULL AND ${notPrivateSql('b."spawnKey"')} AND ('owner' = ANY (string_to_array(replace(s.role, ' ', ''), ','))
      OR EXISTS (SELECT 1 FROM sticks_assignments a WHERE a.bot_id = b.id AND (a.person = $1 OR $1 LIKE '%/' || a.person)))
), found AS (
  SELECT mine.id, t.* FROM mine CROSS JOIN LATERAL (
    SELECT 'job' AS kind, t.title AS text, CASE WHEN t.status = 'review' THEN t."updatedAt" ELSE t."completedAt" END AS at, false AS failed
      FROM tickets t
     WHERE t."assigneeBotId" = mine.id AND t."archivedAt" IS NULL
       AND (t.status = 'review' OR (t.status IN ('done', 'closed') AND t."completedAt" IS NOT NULL))
     ORDER BY 3 DESC LIMIT 1) t
  UNION ALL
  SELECT mine.id, w.* FROM mine CROSS JOIN LATERAL (
    SELECT CASE WHEN r.trigger = 'routine' THEN 'timed' ELSE 'chat' END, COALESCE(o.name, ''), r."completedAt", false
      FROM runs r LEFT JOIN routines o ON o.id = r."routineId"
     WHERE r."botId" = mine.id AND r."userId" = $1 AND r.trigger IN ('user', 'routine') AND r.status = 'completed' AND r."completedAt" IS NOT NULL
       AND (o."memberUserId" IS NULL OR o."memberUserId" = $1) AND ${USED_TOOLS}
     ORDER BY r."completedAt" DESC LIMIT 1) w
  UNION ALL
  SELECT mine.id, f.* FROM mine CROSS JOIN LATERAL (
    SELECT CASE r.trigger WHEN 'routine' THEN 'timed' WHEN 'tickets' THEN 'job' ELSE 'chat' END,
           COALESCE(o.name, CASE WHEN r.trigger = 'tickets' THEN (SELECT CASE WHEN count(*) = 1 THEN min(t.title) END FROM tickets t
             WHERE t."assigneeBotId" = mine.id AND t."archivedAt" IS NULL AND t.status IN ('todo', 'doing', 'blocked') AND t."createdAt" <= r."createdAt") END, ''),
           r."completedAt", true
      FROM runs r LEFT JOIN routines o ON o.id = r."routineId"
     WHERE r."botId" = mine.id AND r."userId" = $1 AND r.trigger IN ('user', 'routine', 'tickets') AND r.status = 'failed' AND r."completedAt" IS NOT NULL
       AND (o."memberUserId" IS NULL OR o."memberUserId" = $1)
       AND NOT EXISTS (SELECT 1 FROM runs l WHERE l."threadId" = r."threadId" AND l.status = 'completed' AND l."completedAt" > r."completedAt")
     ORDER BY r."completedAt" DESC LIMIT 1) f
)
SELECT DISTINCT ON (id) id, kind, left(btrim(regexp_replace(text, '\\s+', ' ', 'g')), ${MOST_LETTERS}) AS text,
       to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, failed
  FROM found ORDER BY id, found.at DESC, (kind = 'chat')`;

export async function lastResults(query: SqlQuery, userId: string): Promise<LastResult[]> {
  await ensureTable(query, ASSIGNMENTS_TABLE_SQL);
  const rows = (await query(RESULTS_SQL, [userId])) as LastResult[];
  return rows.map((r) => ({ id: r.id, kind: r.kind, text: r.text, at: r.at, failed: r.failed }));
}
