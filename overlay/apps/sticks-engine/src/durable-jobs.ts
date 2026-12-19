// Jobs that survive a restart (Ray 2026-12-19: "make sticks stable than" upstream).
//
// The engine runs upstream's jobs in memory (one process, spec 4.2). Upstream's default driver keeps them in Postgres
// instead, so there a restart loses nothing and a failed job is tried again. In memory, before patches 0080 and 0081, a
// restart (12 on 12 Dec alone, every deploy is one) dropped every job not yet run: the 12-minute second try of a failed
// Morning brief (routine-second-try.ts), approval and wait expiries, a computer's sleep, a chat's history summary. And a
// job that threw once was gone.
//
// This is the journal patch 0081 asks for: the in-memory queue tells it about each job, and this keeps a copy in the
// engine's own table, `sticks_jobs`. On every start the queued copies go back on the queue as they were (their due time
// and the tries they had used). A job that fails its last try stays as `dead` for a week, so the hub admin can see what
// gave up and send it again (the replay routes in engine.ts). Upstream's handlers already run under Postgres's
// at-least-once delivery, so a job put back after a crash that ran it just before is harmless.
import { randomUUID } from "node:crypto";

import type { JobJournal, JournaledJob } from "../../../packages/adapters/src/runs/wakeups/in-memory-job-queue.ts";
import type { SqlQuery } from "./plugin-draft-store.js";

export const DURABLE_JOBS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_jobs (
  id text PRIMARY KEY,
  version text NOT NULL,
  name text NOT NULL,
  payload jsonb NOT NULL,
  available_at timestamptz,
  replace_key text,
  queue_name text,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 25,
  state text NOT NULL DEFAULT 'queued',
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
)`;
export const DURABLE_JOBS_INDEX_SQL = `CREATE INDEX IF NOT EXISTS sticks_jobs_state ON sticks_jobs (state, updated_at)`;

/** As long as upstream keeps a job that gave up (DEAD_JOB_RETENTION_DAYS), to look into one after a weekend. */
export const DEAD_JOB_DAYS = 7;
/** The longest error kept with a job that gave up: its first line only. */
export const ERROR_CHARS = 300;

export async function ensureDurableJobsTable(query: SqlQuery): Promise<void> {
  await query(DURABLE_JOBS_TABLE_SQL);
  await query(DURABLE_JOBS_INDEX_SQL);
}

/** The first line of an error, cut to ERROR_CHARS. Pure; tested. */
export function errorLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return (text.split("\n")[0] ?? "").trim().slice(0, ERROR_CHARS);
}

/** The journal the queue writes to (patch 0081). */
export function sqlJobJournal(query: SqlQuery): JobJournal {
  const upsert = (job: JournaledJob, state: "queued" | "dead", error: string | null) =>
    query(
      `INSERT INTO sticks_jobs (id, version, name, payload, available_at, replace_key, queue_name, attempts, max_attempts, state, last_error, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, now())
       ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, name = EXCLUDED.name, payload = EXCLUDED.payload,
         available_at = EXCLUDED.available_at, replace_key = EXCLUDED.replace_key, queue_name = EXCLUDED.queue_name,
         attempts = EXCLUDED.attempts, max_attempts = EXCLUDED.max_attempts, state = EXCLUDED.state,
         last_error = EXCLUDED.last_error, updated_at = now()
       ${state === "dead" ? "WHERE sticks_jobs.version = EXCLUDED.version" : ""}`,
      [
        job.id,
        job.version,
        job.name,
        JSON.stringify(job.payload ?? null),
        job.availableAt ?? null,
        job.replaceKey ?? null,
        job.queueName ?? null,
        job.attempts,
        job.maxAttempts,
        state,
        error,
      ],
    ).then(() => undefined);
  return {
    saved: (job) => upsert(job, "queued", null),
    ended: (id, version) =>
      query(`DELETE FROM sticks_jobs WHERE id = $1 AND version = $2 AND state = 'queued'`, [id, version]).then(() => undefined),
    gaveUp: (job, error) => upsert(job, "dead", errorLine(error)),
  };
}

type Row = {
  id: string;
  version: string;
  name: string;
  payload: unknown;
  available_at: Date | string | null;
  replace_key: string | null;
  queue_name: string | null;
  attempts: number | string;
  max_attempts: number | string;
};

/** A table row as the queue's journaled job. Pure; tested. */
export function journaledFrom(row: Row): JournaledJob {
  const payload = typeof row.payload === "string" ? (JSON.parse(row.payload) as unknown) : row.payload;
  return {
    id: row.id,
    version: row.version,
    name: row.name as JournaledJob["name"],
    payload,
    ...(row.available_at ? { availableAt: new Date(row.available_at) } : {}),
    ...(row.replace_key ? { replaceKey: row.replace_key } : {}),
    ...(row.queue_name ? { queueName: row.queue_name } : {}),
    attempts: Number(row.attempts) || 0,
    maxAttempts: Number(row.max_attempts) || 25,
  };
}

const ROW_COLUMNS = `id, version, name, payload, available_at, replace_key, queue_name, attempts, max_attempts`;

/** Every job a journal still holds as queued: what a restart left behind. */
export async function queuedJobs(query: SqlQuery): Promise<JournaledJob[]> {
  const rows = (await query(`SELECT ${ROW_COLUMNS} FROM sticks_jobs WHERE state = 'queued' ORDER BY created_at, id`)) as Row[];
  return rows.map(journaledFrom);
}

export type Restorer = { restore(jobs: readonly JournaledJob[]): number };

/** On start: puts back what the last process left queued. Answers how many went back. */
export async function restoreJobs(query: SqlQuery, queue: Restorer): Promise<number> {
  return queue.restore(await queuedJobs(query));
}

export type DeadJob = { id: string; name: string; attempts: number; error: string; at: string };
export type DeadJobs = { counts: Array<{ name: string; count: number }>; latest: DeadJob[] };

/** What gave up in the last DEAD_JOB_DAYS: a count per kind of job and the newest 50, never a payload. */
export async function deadJobs(query: SqlQuery): Promise<DeadJobs> {
  const counts = (await query(
    `SELECT name, count(*)::int AS count FROM sticks_jobs WHERE state = 'dead' GROUP BY name ORDER BY count DESC, name`,
  )) as Array<{ name: string; count: number | string }>;
  const latest = (await query(
    `SELECT id, name, attempts, last_error, updated_at FROM sticks_jobs WHERE state = 'dead' ORDER BY updated_at DESC LIMIT 50`,
  )) as Array<{ id: string; name: string; attempts: number | string; last_error: string | null; updated_at: Date | string }>;
  return {
    counts: counts.map((row) => ({ name: row.name, count: Number(row.count) })),
    latest: latest.map((row) => ({
      id: row.id,
      name: row.name,
      attempts: Number(row.attempts),
      error: row.last_error ?? "",
      at: new Date(row.updated_at).toISOString(),
    })),
  };
}

/**
 * Sends jobs that gave up once more, with fresh tries: one by id, every one of a kind by name, or all. Each is claimed
 * by its version, so two replays never send the same job twice. Answers how many went back on the queue.
 */
export async function replayDeadJobs(query: SqlQuery, queue: Restorer, filter: { id?: string; name?: string } = {}): Promise<number> {
  const where = filter.id ? `AND id = $1` : filter.name ? `AND name = $1` : "";
  const values = filter.id ? [filter.id] : filter.name ? [filter.name] : [];
  const dead = (await query(`SELECT id, version FROM sticks_jobs WHERE state = 'dead' ${where} ORDER BY updated_at`, values)) as Array<{
    id: string;
    version: string;
  }>;
  const claimed: JournaledJob[] = [];
  for (const row of dead) {
    const rows = (await query(
      `UPDATE sticks_jobs SET state = 'queued', version = $3, attempts = 0, available_at = NULL, last_error = NULL, updated_at = now()
        WHERE id = $1 AND version = $2 AND state = 'dead' RETURNING ${ROW_COLUMNS}`,
      [row.id, row.version, randomUUID()],
    )) as Row[];
    if (rows[0]) claimed.push(journaledFrom(rows[0]));
  }
  return claimed.length ? queue.restore(claimed) : 0;
}

/** Forgets jobs that gave up more than DEAD_JOB_DAYS ago. */
export async function pruneDeadJobs(query: SqlQuery, now: Date = new Date()): Promise<void> {
  await query(`DELETE FROM sticks_jobs WHERE state = 'dead' AND updated_at < $1`, [new Date(now.getTime() - DEAD_JOB_DAYS * 86_400_000)]);
}
