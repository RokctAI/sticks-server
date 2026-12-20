// A daily check of every Stick's routines (queue item 89, Mercury's "doctor" idea, cosmicstack-labs/mercury-agent, MIT,
// set aside by Ray 2026-12-17). A routine can stop working without a word: nothing can start it any more, the MCP
// server its change watch listens to was removed, its owner's account was switched off (every tick is then skipped),
// it is set to run in a member's private chat on a Stick that is shared (it runs nowhere), it is simply late, or its
// Stick is busy at every tick, so each tick is skipped and the routine never runs (queue item 122), or an event that
// starts it can no longer arrive (queue item 103): "trigger_gone".
// Once a day the engine looks at every routine that is on, writes what it found, and the reliability report
// (GET /internal/reliability, reliability.ts) shows the latest list and how many problems each day's check found.
//
// One skip on purpose is not a problem: a tick skipped because the Stick was busy (routine-busy-skip.ts) or off duty
// moves the next run on, so the routine is never late for it. But a routine skipped again and again with no run in
// between is: it is "always_busy", by the same rule as the reliability report's skips[].notRun (NOT_RUN_MIN_SKIPS
// skips in the last BUSY_DAYS, read from sticks_routine_skips, and no run since the first of them). Routines of an archived Stick, or in a space that is
// paused or being deleted, are left out, because they wait on purpose.
//
// A routine's events arrive only through what upstream wires them to (webhook-inbound.ts, messaging-routine-wakes.ts,
// email-inbound.ts), and only for routines of the Stick's creator, as resolveRoutineEvents (routine-triggers.ts) requires
// when one is made:
// - chat: the message reaches the Stick through the person's messaging identity (messaging_identities, one per Stick
//   and person) for that chat app. Slack messages in a workspace channel come through the Slack install instead
//   (messaging_installations, external_conversations) or the server's own team chat Stick (TEAM_CHAT_BOT_ID), so a
//   Slack routine counts as connected when any of those is there: never a false alarm.
// - webhook and Git: every delivery is checked against the Stick's webhook key (bots.webhookSecretId, a "webhook"
//   secret of the Stick's creator in its space); without it every delivery is refused.
// - email: mail reaches the Stick at its address (bot_email_addresses).
// A routine whose event has no way in is "trigger_gone", and `trigger` says which event it is.
//
// Ids, kinds and times only, like the rest of the report: never a routine's name, prompt or a person's name.
import type { SqlQuery } from "./plugin-draft-store.js";
import { NOT_RUN_MIN_SKIPS, ROUTINE_SKIPS_TABLE_SQL } from "./routine-busy-skip.js";

export const ROUTINE_CHECKS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_routine_checks (
  checked_at timestamptz NOT NULL DEFAULT now(),
  routines integer NOT NULL DEFAULT 0,
  problems jsonb NOT NULL DEFAULT '[]'::jsonb
)`;
/** A check is due when the last one is older than this (a day, less a little so the hourly look never drifts). */
export const CHECK_EVERY_MS = 23 * 60 * 60_000;
/** The engine looks this often whether a check is due. */
export const LOOK_EVERY_MS = 60 * 60_000;
/** A routine whose next run is more than this in the past did not run when it was due. */
export const LATE_MS = 60 * 60_000;
/** This many ended runs in a row, all failed, make a routine "failing". */
export const FAILING_RUNS = 3;
/** Skipped ticks are counted over this many days, counted as the reliability report counts its default 7 (reliability.ts). */
export const BUSY_DAYS = 7;
/** Checks are kept as long as the longest report (reliability.ts MAX_DAYS). */
export const KEEP_DAYS = 90;
/** The most problems one check keeps, so one broken space cannot grow the table without limit. */
export const MAX_PROBLEMS = 500;

export const PROBLEM_KINDS = [
  "owner_off",
  "no_chat",
  "tool_gone",
  "trigger_gone",
  "no_trigger",
  "no_next_run",
  "late",
  "always_busy",
  "failing",
  "paused_by_failures",
] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];

/** What each kind means, for the hub admin reading the report. */
export const PROBLEM_MEANINGS: Record<ProblemKind, string> = {
  owner_off: "Its owner's account is switched off, so every tick is skipped.",
  no_chat: "It has no chat to run in (a member's private routine on a shared Stick, or the Stick has no chat).",
  tool_gone: "Its change watch listens to an MCP server that was removed.",
  trigger_gone:
    "An event that starts it can no longer arrive: its chat app is not connected to its Stick, its Stick has no webhook key (webhook and Git events), or its Stick has no email address. The trigger field says which.",
  no_trigger: "It is on but has no schedule, watch or event, so nothing can start it.",
  no_next_run: "It has a schedule or watch but no next run, so it never wakes.",
  late: "It did not run when it was due.",
  always_busy: "Its Stick is busy at every tick, so each tick is skipped and it has not run since.",
  failing: `Its last ${FAILING_RUNS} runs all failed.`,
  paused_by_failures: "Failing runs paused it; its owner has to turn it on again.",
};

/** The event a "trigger_gone" routine waits for: "webhook" covers webhook and Git events, which share the Stick's key. */
export const GONE_TRIGGERS = ["chat", "webhook", "email"] as const;
export type GoneTrigger = (typeof GONE_TRIGGERS)[number];

export type Problem = {
  routine: string;
  stick: string;
  space: string;
  kind: ProblemKind;
  since: string | null;
  /** Only on "trigger_gone": the event whose way in is gone. */
  trigger?: GoneTrigger;
};
type Diagnosis = { kind: ProblemKind; since: string | null; trigger?: GoneTrigger };
export type Check = { checkedAt: string; routines: number; problems: Problem[] };

/** One routine as the check reads it (column names as the SQL below gives them). */
export type RoutineRow = {
  id: string;
  botId: string;
  spaceId: string;
  active: boolean;
  crons: string[] | null;
  hasWatch: boolean;
  hasEvents: boolean;
  nextRunAt: Date | string | null;
  updatedAt: Date | string | null;
  failurePaused: boolean;
  memberUserId: string | null;
  shared: boolean;
  hasChat: boolean;
  ownerOff: Date | string | null;
  toolThere: boolean;
  /** False when the routine starts on a chat app's messages and nothing brings them to its Stick. */
  chatThere: boolean;
  /** False when it starts on webhook or Git events and its Stick has no webhook key its creator holds. */
  webhookKeyThere: boolean;
  /** False when it starts on email and its Stick has no address (or the routine is not the Stick creator's). */
  emailThere: boolean;
  /** Statuses of the routine's last ended runs, newest first. */
  lastEnds: string[] | null;
  lastEndAt: Date | string | null;
  /** Ticks skipped in the last BUSY_DAYS because the Stick was busy (0 or null when none). */
  busySkips: number | string | null;
  /** The first of those skipped ticks. */
  busyFirstDue: Date | string | null;
  /** True when the routine has not run since that first skipped tick. */
  busyNotRun: boolean | null;
};

const iso = (value: Date | string | null | undefined): string | null => {
  if (value == null) return null;
  const at = new Date(value);
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
};

/** The one problem a routine has (the first that applies), or undefined when it is fine. Pure; tested. */
export function diagnose(row: RoutineRow, now: Date): Diagnosis | undefined {
  if (!row.active) return row.failurePaused ? { kind: "paused_by_failures", since: iso(row.updatedAt) } : undefined;
  if (row.ownerOff) return { kind: "owner_off", since: iso(row.ownerOff) };
  if (!row.hasChat || (row.memberUserId && row.shared)) return { kind: "no_chat", since: iso(row.updatedAt) };
  if (!row.toolThere) return { kind: "tool_gone", since: null };
  const gone = goneTrigger(row);
  if (gone) return { kind: "trigger_gone", since: null, trigger: gone };
  const scheduled = (row.crons ?? []).some((cron) => cron.trim() !== "") || row.hasWatch;
  if (!scheduled && !row.hasEvents) return { kind: "no_trigger", since: iso(row.updatedAt) };
  if (scheduled && row.nextRunAt == null && !row.hasEvents) return { kind: "no_next_run", since: iso(row.updatedAt) };
  const next = row.nextRunAt == null ? NaN : new Date(row.nextRunAt).getTime();
  if (scheduled && Number.isFinite(next) && now.getTime() - next > LATE_MS) return { kind: "late", since: iso(row.nextRunAt) };
  if (row.busyNotRun && (Number(row.busySkips) || 0) >= NOT_RUN_MIN_SKIPS) return { kind: "always_busy", since: iso(row.busyFirstDue) };
  const ends = row.lastEnds ?? [];
  if (ends.length >= FAILING_RUNS && ends.slice(0, FAILING_RUNS).every((status) => status === "failed")) {
    return { kind: "failing", since: iso(row.lastEndAt) };
  }
  return undefined;
}

/** The first of the routine's events that can no longer arrive, or undefined. Pure; tested. */
export function goneTrigger(row: Pick<RoutineRow, "chatThere" | "webhookKeyThere" | "emailThere">): GoneTrigger | undefined {
  if (row.chatThere === false) return "chat";
  if (row.webhookKeyThere === false) return "webhook";
  if (row.emailThere === false) return "email";
  return undefined;
}

/** Every routine's problem, sorted by kind then routine id, at most MAX_PROBLEMS. Pure; tested. */
export function problemsOf(rows: RoutineRow[], now: Date): Problem[] {
  const found: Problem[] = [];
  for (const row of rows) {
    const problem = diagnose(row, now);
    if (problem) found.push({ routine: row.id, stick: row.botId, space: row.spaceId, ...problem });
  }
  const order = (kind: ProblemKind) => PROBLEM_KINDS.indexOf(kind);
  found.sort((a, b) => order(a.kind) - order(b.kind) || a.routine.localeCompare(b.routine));
  return found.slice(0, MAX_PROBLEMS);
}

/**
 * Routines that are on, or that failing runs paused, outside archived Sticks and paused or closing spaces. $1 is the first
 * UTC day (YYYY-MM-DD) whose skipped ticks count; $2 the server's team chat Stick, or '' when it has none.
 */
export const ROUTINES_SQL = `
SELECT r.id, r."botId", r."spaceId", r.active, r.crons, r."nextRunAt", r."updatedAt", r."failurePaused",
       r."memberUserId",
       (r.watch IS NOT NULL AND jsonb_typeof(r.watch::jsonb) = 'object') AS "hasWatch",
       (r."webhookEnabled" OR r."githubEnabled" OR coalesce(r."messageProvider", '') <> '' OR r."emailSenders" IS NOT NULL) AS "hasEvents",
       (coalesce(b."conversationMode", 'shared') <> 'private') AS shared,
       EXISTS (SELECT 1 FROM threads t WHERE t."botId" = b.id) AS "hasChat",
       u."deactivatedAt" AS "ownerOff",
       (r.watch::jsonb -> 'mcpEvent' ->> 'serverId' IS NULL
         OR EXISTS (SELECT 1 FROM mcp_servers m WHERE m.id = r.watch::jsonb -> 'mcpEvent' ->> 'serverId')) AS "toolThere",
       (coalesce(r."messageProvider", '') = ''
         OR EXISTS (SELECT 1 FROM messaging_identities i
                     WHERE i."botId" = r."botId" AND i."userId" = r."userId" AND i.provider = r."messageProvider")
         OR (r."messageProvider" = 'slack'
             AND (r."botId" = $2::text
                  OR EXISTS (SELECT 1 FROM messaging_installations mi WHERE mi."botId" = r."botId")
                  OR EXISTS (SELECT 1 FROM external_conversations ec WHERE ec."botId" = r."botId" AND ec.provider = 'slack')))
       ) AS "chatThere",
       (NOT (r."webhookEnabled" OR r."githubEnabled")
         OR (r."userId" = b."userId"
             AND EXISTS (SELECT 1 FROM secrets k
                          WHERE k.id = b."webhookSecretId" AND k.kind = 'webhook' AND k."userId" = b."userId" AND k."spaceId" = b."spaceId"))
       ) AS "webhookKeyThere",
       (r."emailSenders" IS NULL
         OR (r."userId" = b."userId" AND EXISTS (SELECT 1 FROM bot_email_addresses a WHERE a."botId" = r."botId"))
       ) AS "emailThere",
       ends.statuses AS "lastEnds", ends.last_at AS "lastEndAt",
       busy.skips AS "busySkips", busy.first_due AS "busyFirstDue",
       (busy.first_due IS NOT NULL AND (r."lastRunAt" IS NULL OR r."lastRunAt" < busy.first_due)) AS "busyNotRun"
  FROM routines r
  JOIN bots b ON b.id = r."botId"
  JOIN spaces s ON s.id = r."spaceId"
  LEFT JOIN "user" u ON u.id = r."userId"
  LEFT JOIN LATERAL (
    SELECT array_agg(e.ended ORDER BY e."createdAt" DESC) AS statuses, max(e."createdAt") AS last_at
      FROM (SELECT CASE WHEN status = 'cancelled' THEN 'failed' ELSE status END AS ended, "createdAt"
              FROM runs
             WHERE "routineId" = r.id
               AND (status IN ('completed', 'failed') OR (status = 'cancelled' AND coalesce(error, '') <> ''))
             ORDER BY "createdAt" DESC LIMIT ${FAILING_RUNS}) e
  ) ends ON true
  LEFT JOIN LATERAL (
    SELECT sum(k.skips)::int AS skips, min(k.first_due) AS first_due
      FROM sticks_routine_skips k WHERE k.routine = r.id AND k.day >= $1::date
  ) busy ON true
 WHERE (r.active OR r."failurePaused")
   AND b."archivedAt" IS NULL AND s."pausedAt" IS NULL AND s."deletingAt" IS NULL`;

/** What the check needs from the server's settings. */
export type CheckOptions = {
  /** The server's team chat Stick (TEAM_CHAT_BOT_ID), which takes Slack messages without a messaging identity. */
  teamChatBotId?: string;
};

/** The check's settings from the engine's environment (the same names upstream's env.ts reads). */
export function checkOptionsFrom(env: NodeJS.ProcessEnv): CheckOptions {
  const teamChatBotId = (env.TEAM_CHAT_BOT_ID ?? env.SLACK_RAKAZO_BOT_ID ?? "").trim();
  return teamChatBotId ? { teamChatBotId } : {};
}

/** Look at every routine now and write what was found. */
export async function checkRoutines(query: SqlQuery, now: Date = new Date(), options: CheckOptions = {}): Promise<Check> {
  await query(ROUTINE_CHECKS_TABLE_SQL);
  await query(ROUTINE_SKIPS_TABLE_SQL);
  const firstDay = new Date(now.getTime() - BUSY_DAYS * 86_400_000).toISOString().slice(0, 10);
  const rows = (await query(ROUTINES_SQL, [firstDay, options.teamChatBotId ?? ""])) as RoutineRow[];
  const problems = problemsOf(rows, now);
  await query(`INSERT INTO sticks_routine_checks (checked_at, routines, problems) VALUES ($1, $2, $3::jsonb)`, [
    now,
    rows.length,
    JSON.stringify(problems),
  ]);
  await query(`DELETE FROM sticks_routine_checks WHERE checked_at < $1`, [new Date(now.getTime() - KEEP_DAYS * 86_400_000)]);
  return { checkedAt: now.toISOString(), routines: rows.length, problems };
}

/** The latest check, or null before the first one. */
export async function latestCheck(query: SqlQuery): Promise<Check | null> {
  await query(ROUTINE_CHECKS_TABLE_SQL);
  const rows = (await query(
    `SELECT checked_at, routines, problems FROM sticks_routine_checks ORDER BY checked_at DESC LIMIT 1`,
  )) as Array<{ checked_at: Date | string; routines: number | string; problems: Problem[] | string }>;
  const row = rows[0];
  if (!row) return null;
  const problems = typeof row.problems === "string" ? (JSON.parse(row.problems) as Problem[]) : row.problems;
  return { checkedAt: iso(row.checked_at) ?? "", routines: Number(row.routines) || 0, problems };
}

/** Run the check when the last one is a day old (or there is none). Returns the new check, or undefined. */
export async function checkRoutinesIfDue(
  query: SqlQuery,
  now: Date = new Date(),
  options: CheckOptions = {},
): Promise<Check | undefined> {
  const last = await latestCheck(query);
  if (last && now.getTime() - new Date(last.checkedAt).getTime() < CHECK_EVERY_MS) return undefined;
  return checkRoutines(query, now, options);
}

/** Problems each day's latest check found, by day (YYYY-MM-DD), since `since`. */
export async function problemsByDay(query: SqlQuery, since: Date): Promise<Array<{ day: string; problems: number }>> {
  await query(ROUTINE_CHECKS_TABLE_SQL);
  const rows = (await query(
    `SELECT DISTINCT ON (1) to_char(date_trunc('day', checked_at), 'YYYY-MM-DD') AS day, jsonb_array_length(problems) AS problems
       FROM sticks_routine_checks WHERE checked_at >= $1 ORDER BY 1, checked_at DESC`,
    [since],
  )) as Array<{ day: string; problems: number | string }>;
  return rows.map((row) => ({ day: String(row.day).slice(0, 10), problems: Number(row.problems) || 0 }));
}

/** How many problems of each kind, every kind listed (0 when none). Pure; tested. */
export function countByKind(problems: Problem[]): Record<ProblemKind, number> {
  const counts = Object.fromEntries(PROBLEM_KINDS.map((kind) => [kind, 0])) as Record<ProblemKind, number>;
  for (const problem of problems) counts[problem.kind] += 1;
  return counts;
}
