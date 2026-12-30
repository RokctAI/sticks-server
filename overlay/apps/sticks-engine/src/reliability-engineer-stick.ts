// The hub's reliability engineer Stick (Ray 2026-12-09, sticks-server #206; Ray 2026-12-11: "do we really need a stick to see
// or only to act on it?"). Seeing costs no tokens: the hub's own code (core pulsar/error_watch.py) watches the Error
// Log and alerts the admin. Only a NEW kind of error wakes this Stick, through POST /internal/bugs/new, to find the
// cause and open a fix PR (develop only). It was never made before: builder-bugs.ts had no caller.
import { randomUUID } from "node:crypto";

import { type BugSignal, bugsToFile } from "./builder-bugs.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { hubTeamSpace, renewWords } from "./hub-team.js";
import { ONCE_CRON } from "./personalize.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureStickSetup } from "./stick-setup.js";
import { namedStick, renameRoleNamedStick } from "./stick-names.js";

export const RELIABILITY_ENGINEER_SPAWN_KEY = "sticks-hub-reliability-engineer";
/** The role (description); the Stick itself gets a person's name (stick-names.ts, Ray 2026-12-13). */
export const RELIABILITY_ENGINEER_PURPOSE = "Finds the cause of new errors";
export const RELIABILITY_ENGINEER_ROLE = "Reliability engineer";
export const BUG_RUN_NAME = "New errors";
export const MAX_SIGNALS = 20;
export const RELIABILITY_ENGINEER_INSTRUCTIONS =
  "You are the hub's reliability engineer. Your job is bugs only: a security check is not yours to give, and when an error looks like a security problem you tell your owner so. The hub's own code already watches the error log and tells the owner; you are " +
  "woken only for a new kind of error. For each one, find where it fails from the error's place in the code, find " +
  "the cause in the product's repositories, and open one small fix PR to develop (never to main). If you cannot find " +
  "the cause, say what you checked and what you need. You never see customer data, never change production and " +
  "never merge. You are a Stick, never a bot, and you never name the engine.";

/** The words of before, in one that was made with them (Ray 2026-12-28: "Reliability engineer says there is a stick for security"). */
export const RELIABILITY_ENGINEER_WORDS_NOW: ReadonlyArray<readonly [was: string, now: string]> = [
  ["Your job is bugs only, never security (security is its own Stick).", "Your job is bugs only: a security check is not yours to give, and when an error looks like a security problem you tell your owner so."],
];

type Stick = { id: string; spaceId: string; userId: string };

/** The reliability engineer. Once the hub team has its own space (hub-team.ts), it lives there, owned by the hub's
 * owner, and one left beside the lead from before is archived (archived, not deleted: it can be brought back).
 * Before that, it is made once beside the hub's lead Stick (same space and owner). Undefined until the lead exists. */
export async function ensureReliabilityEngineer(query: SqlQuery, now: Date = new Date()): Promise<Stick | undefined> {
  const hub = await hubTeamSpace(query);
  const found = (await query(
    hub
      ? `SELECT id, "spaceId", "userId" FROM bots WHERE "spawnKey" = $1 AND "spaceId" = $2 LIMIT 1`
      : `SELECT id, "spaceId", "userId" FROM bots WHERE "spawnKey" = $1 LIMIT 1`,
    hub ? [RELIABILITY_ENGINEER_SPAWN_KEY, hub] : [RELIABILITY_ENGINEER_SPAWN_KEY],
  )) as Stick[];
  if (found[0]) {
    await renameRoleNamedStick(query, found[0].id, RELIABILITY_ENGINEER_ROLE, RELIABILITY_ENGINEER_PURPOSE, now);
    await renewWords(query, found[0].id, RELIABILITY_ENGINEER_WORDS_NOW, now);
    return found[0];
  }
  const lead = (await query(`SELECT id, "spaceId", "userId" FROM bots WHERE "spawnKey" = $1 LIMIT 1`, [LEAD_SPAWN_KEY])) as Stick[];
  if (!lead[0]) return undefined;
  const stick = { id: randomUUID(), spaceId: hub ?? lead[0].spaceId, userId: lead[0].userId };
  const named = await namedStick(query, stick.userId, RELIABILITY_ENGINEER_ROLE, RELIABILITY_ENGINEER_PURPOSE, RELIABILITY_ENGINEER_INSTRUCTIONS);
  await query(
    `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
    [stick.id, stick.spaceId, stick.userId, named.name, named.description, named.instructions, "#E5484D", RELIABILITY_ENGINEER_SPAWN_KEY, now],
  );
  await ensureStickSetup(query, stick, now);
  if (hub) {
    await query(
      `UPDATE bots SET "archivedAt" = $3, "updatedAt" = $3 WHERE "spawnKey" = $1 AND "spaceId" <> $2 AND "archivedAt" IS NULL`,
      [RELIABILITY_ENGINEER_SPAWN_KEY, hub, now],
    );
  }
  return stick;
}

/** The run's prompt: one line per new error (where it failed and its first line), never request data. */
export function bugPrompt(signals: BugSignal[]): string {
  const lines = bugsToFile(signals.slice(0, MAX_SIGNALS), new Set()).map((b, i) => `${i + 1}. ${b.feature}: ${b.explanation}`);
  const detail = signals
    .slice(0, MAX_SIGNALS)
    .map((s) => (s.source === "error_log" ? `- ${s.method}${s.site ? ` (${s.site})` : ""}: ${s.error.split("\n")[0]?.slice(0, 200)}` : ""))
    .filter(Boolean);
  return ["New kinds of error reached the hub's error log.", ...lines, "Details:", ...detail,
    "Find each cause and open a fix PR to develop, then reply with one line per error: the PR, or what blocks it."].join("\n");
}

/** Wakes the reliability engineer once for these new errors. Returns the run's id, or undefined when there is no Stick yet. */
export async function wakeReliabilityEngineer(
  query: SqlQuery,
  signals: BugSignal[],
  timezone: string,
  wake: (routineId: string, at: Date) => Promise<unknown>,
  now: Date = new Date(),
): Promise<string | undefined> {
  if (!signals.length) return undefined;
  const stick = await ensureReliabilityEngineer(query, now);
  if (!stick) return undefined;
  const id = randomUUID();
  await query(
    `INSERT INTO routines (id, "spaceId", "botId", "userId", name, prompt, crons, timezone, active, notify, "nextRunAt", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true, $9, $10, $10)`,
    [id, stick.spaceId, stick.id, stick.userId, BUG_RUN_NAME, bugPrompt(signals), [ONCE_CRON], timezone, now, now],
  );
  await wake(id, now);
  return id;
}

/** The request body's error signals, checked: {signals: [{method, error, site?}]}. */
export function signalsFrom(body: unknown): BugSignal[] {
  const list = (body as { signals?: unknown })?.signals;
  if (!Array.isArray(list)) return [];
  const out: BugSignal[] = [];
  for (const s of list.slice(0, MAX_SIGNALS)) {
    const r = s as Record<string, unknown>;
    if (typeof r?.method !== "string" || typeof r.error !== "string") continue;
    out.push({ source: "error_log", method: r.method.slice(0, 140), error: r.error.slice(0, 2000), site: typeof r.site === "string" ? r.site.slice(0, 120) : undefined });
  }
  return out;
}
