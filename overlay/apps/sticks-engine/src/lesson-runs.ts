// Live lesson runs (Ray, 4 Dec, agent .rokct/decision_log.md "Sticks facts"). The tenant's Pulsar starts a run when a
// live lesson begins: the engine makes that run's host Stick and keeps the run's script with its start time. The host
// reads only what has been taught so far through its built-in lesson_script_so_far tool (patch 0026), worked out from
// the clock at the moment a student writes, never the rest of the script. Pulsar ends the run, and the Stick and the
// stored script go; a run that Pulsar never ends is ended here after MOST_HOURS. Recordings never start a run.
import type { SqlQuery } from "./plugin-draft-store.js";

export const LESSON_RUNS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_lesson_runs (
  stick_id text PRIMARY KEY,
  space_id text NOT NULL,
  run_id text NOT NULL,
  started_at timestamptz NOT NULL,
  script jsonb NOT NULL,
  UNIQUE (space_id, run_id)
)`;
/** The host's own space (lesson-host.ts ensureLessonSpace); older rows have none. */
export const LESSON_RUNS_HOST_SPACE_SQL = `ALTER TABLE sticks_lesson_runs ADD COLUMN IF NOT EXISTS host_space_id text`;

/** One part of a lesson script: what is taught from `startsAtSeconds` into the lesson. */
export type ScriptPart = { startsAtSeconds: number; text: string };

export class LessonRunError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Checks a script from the caller: a list of {starts_at_seconds, text}, at most 500 parts and 200,000 characters. */
export function parseScript(raw: unknown): ScriptPart[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 500) throw new LessonRunError("script must be a list of 1 to 500 parts", 400);
  let total = 0;
  return raw.map((p) => {
    const at = (p as { starts_at_seconds?: unknown })?.starts_at_seconds;
    const text = (p as { text?: unknown })?.text;
    if (typeof at !== "number" || !Number.isFinite(at) || at < 0) throw new LessonRunError("each part needs starts_at_seconds (0 or more)", 400);
    if (typeof text !== "string" || !text.trim()) throw new LessonRunError("each part needs text", 400);
    total += text.length;
    if (total > 200_000) throw new LessonRunError("script is too long", 400);
    return { startsAtSeconds: at, text };
  });
}

/** The parts already taught `elapsedSeconds` into the lesson, in order. Before the start nothing is taught. */
export function taughtSoFar(script: ScriptPart[], elapsedSeconds: number): ScriptPart[] {
  return script.filter((p) => p.startsAtSeconds <= elapsedSeconds).sort((a, b) => a.startsAtSeconds - b.startsAtSeconds);
}

async function ensureTable(query: SqlQuery): Promise<void> {
  await query(LESSON_RUNS_TABLE_SQL, []);
  await query(LESSON_RUNS_HOST_SPACE_SQL, []);
}

export async function saveLessonRun(query: SqlQuery, run: { stickId: string; spaceId: string; runId: string; startedAt: Date; script: ScriptPart[]; hostSpaceId?: string }): Promise<void> {
  await ensureTable(query);
  await query(
    `INSERT INTO sticks_lesson_runs (stick_id, space_id, run_id, started_at, script, host_space_id) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (stick_id) DO UPDATE SET started_at = EXCLUDED.started_at, script = EXCLUDED.script, host_space_id = EXCLUDED.host_space_id`,
    [run.stickId, run.spaceId, run.runId, run.startedAt, JSON.stringify(run.script), run.hostSpaceId ?? null],
  );
}

/** A live run of the tenant's space: its host Stick and the host's own space. */
export async function lessonRun(query: SqlQuery, spaceId: string, runId: string): Promise<{ stickId: string; hostSpaceId: string | null } | undefined> {
  await ensureTable(query);
  const rows = (await query(`SELECT stick_id, host_space_id FROM sticks_lesson_runs WHERE space_id = $1 AND run_id = $2`, [spaceId, runId])) as Array<{ stick_id: string; host_space_id: string | null }>;
  return rows[0] ? { stickId: rows[0].stick_id, hostSpaceId: rows[0].host_space_id } : undefined;
}

/** What the host Stick may know right now: the taught parts and the minutes elapsed. Undefined when it hosts no run. */
export async function scriptForStick(query: SqlQuery, stickId: unknown, now: Date = new Date()): Promise<{ elapsedMinutes: number; taught: ScriptPart[] } | undefined> {
  if (typeof stickId !== "string" || !stickId) return undefined;
  await ensureTable(query);
  const rows = (await query(`SELECT started_at, script FROM sticks_lesson_runs WHERE stick_id = $1`, [stickId])) as Array<{ started_at: Date | string; script: ScriptPart[] | string }>;
  if (!rows[0]) return undefined;
  const script = typeof rows[0].script === "string" ? (JSON.parse(rows[0].script) as ScriptPart[]) : rows[0].script;
  const elapsed = (now.getTime() - new Date(rows[0].started_at).getTime()) / 1000;
  return { elapsedMinutes: Math.max(0, Math.floor(elapsed / 60)), taught: taughtSoFar(script, elapsed) };
}

export type LessonRunRow = { spaceId: string; runId: string; hostSpaceId: string | null };

/** Longer than any lesson: Pulsar takes a lesson without a length for three hours (agent replay host_rules.py). */
export const MOST_HOURS = 4;
/** A script that goes on for longer than that keeps its host until this long after its last part begins. */
const AFTER_LAST_PART_SECONDS = 3_600;

/** The runs that began so long ago that their lesson is over, whoever forgot to end them. */
export async function oldLessonRuns(query: SqlQuery, now: Date = new Date()): Promise<LessonRunRow[]> {
  await ensureTable(query);
  const rows = (await query(`SELECT space_id, run_id, host_space_id, started_at, script FROM sticks_lesson_runs WHERE started_at < $1 ORDER BY started_at`, [
    new Date(now.getTime() - MOST_HOURS * 3_600_000),
  ])) as Array<{ space_id: string; run_id: string; host_space_id: string | null; started_at: Date | string; script: ScriptPart[] | string }>;
  return rows
    .filter((r) => {
      const script = typeof r.script === "string" ? (JSON.parse(r.script) as ScriptPart[]) : r.script;
      const last = script.reduce((most, p) => Math.max(most, p.startsAtSeconds), 0);
      return now.getTime() > new Date(r.started_at).getTime() + (last + AFTER_LAST_PART_SECONDS) * 1000;
    })
    .map((r) => ({ spaceId: r.space_id, runId: r.run_id, hostSpaceId: r.host_space_id }));
}

export async function deleteLessonRun(query: SqlQuery, spaceId: string, runId: string): Promise<void> {
  await ensureTable(query);
  await query(`DELETE FROM sticks_lesson_runs WHERE space_id = $1 AND run_id = $2`, [spaceId, runId]);
}
