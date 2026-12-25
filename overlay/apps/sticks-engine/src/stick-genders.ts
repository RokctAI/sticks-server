// A Stick's name and drawing match (Ray 2026-12-24: "so why you made female stick named ethan?"). The app draws a Stick by
// the pronouns in its description. Sticks we named before that day have none there, so the app drew them by chance. This
// gives them the pronouns of the name we gave. A name that isn't from our lists may be the owner's: it is never changed
// and no gender is guessed for it; the owner picks it in the Stick's settings.
import { BOARD_SPAWN_PREFIX } from "./boards.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { LESSON_HOST_SPAWN_PREFIX } from "./lesson-host.js";
import { MARKET_WATCH_SPAWN_PREFIX } from "./market-watch.js";
import { CHIEF_OF_STAFF_SPAWN_KEY } from "./onboarding-sessions.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import { OWNER_PA_SPAWN_PREFIX } from "./owner-pa.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { RELIABILITY_ENGINEER_SPAWN_KEY } from "./reliability-engineer-stick.js";
import { genderIn, genderOfOurName, pronouns } from "./stick-names.js";

const NAMED_BY_US = [
  LEAD_SPAWN_KEY,
  SENIOR_CHIEF_SPAWN_KEY,
  RELIABILITY_ENGINEER_SPAWN_KEY,
  MARKET_WATCH_SPAWN_PREFIX,
  OWNER_PA_SPAWN_PREFIX,
  ONBOARDING_SPAWN_KEY,
  `${CHIEF_OF_STAFF_SPAWN_KEY}:`,
];
/** Called by their job or lesson, not by a person's name. */
const NOT_PEOPLE = [BOARD_SPAWN_PREFIX, LESSON_HOST_SPAWN_PREFIX];

type Row = { id: string; name: string; description: string | null; spawnKey: string | null; parentBotId: string | null };

/**
 * What a Stick's name and drawing say to each other. `mend`: ours, drawn by chance, and the name tells which. `differ`:
 * a name from our lists drawn as the other gender. `chance`: no pronouns, and the name isn't ours to judge. Pure; tested.
 */
export function drawingOf(row: Omit<Row, "id">): "ok" | "mend" | "differ" | "chance" {
  const from = (keys: readonly string[]) => keys.some((k) => (row.spawnKey ?? "").startsWith(k));
  if (from(NOT_PEOPLE)) return "ok";
  const drawn = genderIn(row.description);
  const named = genderOfOurName(row.name);
  if (drawn) return named && named !== drawn ? "differ" : "ok";
  // A Stick its owner made in the app may have a gender the owner picked there, whatever its name.
  return named && (from(NAMED_BY_US) || row.parentBotId) ? "mend" : "chance";
}

export type GenderPass = { mended: string[]; differ: string[]; chance: string[] };

/** Writes the missing pronouns and answers, by Stick id, what is left for an owner to pick. */
export async function ensureStickGenders(query: SqlQuery): Promise<GenderPass> {
  const rows = (await query(`SELECT id, name, description, "spawnKey", "parentBotId" FROM bots WHERE "archivedAt" IS NULL`, [])) as Row[];
  const pass: GenderPass = { mended: [], differ: [], chance: [] };
  for (const row of rows) {
    const found = drawingOf(row);
    if (found === "differ" || found === "chance") pass[found].push(row.id);
    if (found !== "mend") continue;
    // Only while name and description are as read: a change made meanwhile wins.
    const done = (await query(`UPDATE bots SET description = $2 WHERE id = $1 AND name = $3 AND description = $4 RETURNING id`, [
      row.id,
      `${row.description ?? ""} ${pronouns(genderOfOurName(row.name)!)}`.trim(),
      row.name,
      row.description,
    ])) as unknown[];
    if (done.length) pass.mended.push(row.id);
  }
  return pass;
}
