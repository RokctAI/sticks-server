// Small-model harness: learn from runs (queue item 58, from item 14 and Ray's chat of 2026-12-11, agent #1136).
// Two parts live here:
//  1. Good runs become examples. When a person's chat run finishes cleanly (completed, at least one tool step, no
//     failed call, and no harness event against it: refused, saved differently, given up, figures redone, or held by
//     the second look), it is kept as an example for that Stick's role and tools. Before a later run of the same
//     person in the same space starts, the closest one or two (by the words of the request and the tools it needed)
//     go at the end of the run's instructions (patch 0075), so a small model sees the steps that worked last time.
//  2. Failed runs become role eval cases. A run with a tool_failure, unverified_write or would_escalate event is kept
//     as a case; GET /internal/harness/eval-cases gives them in the roles/evals shape, so the live role evals on the
//     server (tests/test_role_evals.py, ROLE_EVAL_LEARNED) replay them against the model.
//
// Privacy: the tables keep only ids, role names, tool names and the names of the fields a call sent, never what a
// person or a Stick wrote. The words are read back through upstream's Prisma client when needed (it decrypts
// message content), so a deleted message or chat takes its example with it. Examples are shown only to the same
// person in the same space, so one person's requests never reach another person's chat. A thumbs-down on the reply
// drops the example; a thumbs-up ranks it higher.
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { CORRECT_TOOL } from "./correction-limit.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ROLE_END, ROLE_START, parseRoles } from "./role-training.js";

export const RUN_EXAMPLES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_run_examples (
  run_id TEXT PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  space_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  roles TEXT[] NOT NULL DEFAULT '{}',
  tools TEXT[] NOT NULL DEFAULT '{}',
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  ask_message_id TEXT NOT NULL,
  reply_message_id TEXT NOT NULL,
  score INT NOT NULL DEFAULT 0,
  used INT NOT NULL DEFAULT 0,
  dropped BOOLEAN NOT NULL DEFAULT false
)`;
export const RUN_EXAMPLES_INDEX_SQL = `CREATE INDEX IF NOT EXISTS sticks_run_examples_person ON sticks_run_examples (space_id, user_id, at DESC)`;

export const EVAL_CASES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_eval_cases (
  run_id TEXT PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  space_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  roles TEXT[] NOT NULL DEFAULT '{}',
  kind TEXT NOT NULL,
  tool TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  gave_up BOOLEAN NOT NULL DEFAULT false,
  ask_message_id TEXT NOT NULL
)`;

/** Examples kept per person and space; older ones fall out. */
export const MAX_EXAMPLES_PER_PERSON = 200;
/** Candidates read back per run; the closest are picked from these. */
export const CANDIDATES = 25;
/** At most this many examples go into one run. */
export const MAX_PICKED = 2;
const ASK_CHARS = 220;
const REPLY_CHARS = 280;
const MAX_STEPS = 6;

/** Harness events that mean a run did not go well (harness.ts, second-look.ts). */
const FAILURE_KINDS = new Set(["tool_failure", "unverified_write", "would_escalate"]);
const NOT_CLEAN_KINDS = new Set([...FAILURE_KINDS, "number_guard"]);

export type ToolStep = { tool: string; keys: string[]; failed: boolean };
export type RunEvent = { kind: string; tool?: string; reason?: string; detail?: Record<string, unknown> };
export type RunFacts = {
  outcome: string;
  trigger: string;
  ask: string;
  reply: string;
  steps: ToolStep[];
  events: RunEvent[];
};
export type Judged =
  | { kind: "good"; tools: string[]; steps: ToolStep[] }
  | { kind: "failed"; failure: { kind: string; tool: string; reason: string; gaveUp: boolean } }
  | { kind: "skip"; why: string };

/** Steps from a reply's stored tool history (upstream ToolHistorySchema): tool names and the field names sent. */
export function stepsFromToolHistory(stored: unknown): ToolStep[] {
  let parsed: unknown = stored;
  if (typeof stored === "string") {
    try {
      parsed = JSON.parse(stored);
    } catch {
      return [];
    }
  }
  const steps = (parsed as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return [];
  const out: ToolStep[] = [];
  for (const s of steps) {
    if (!s || typeof s !== "object" || typeof (s as { tool?: unknown }).tool !== "string") continue;
    const calls = Array.isArray((s as { calls?: unknown }).calls) ? ((s as { calls: unknown[] }).calls as Array<Record<string, unknown>>) : [];
    const keys = new Set<string>();
    let failed = false;
    for (const c of calls) {
      if (c?.failed === true) failed = true;
      if (typeof c?.arguments !== "string") continue;
      try {
        const args = JSON.parse(c.arguments) as unknown;
        if (args && typeof args === "object" && !Array.isArray(args)) for (const k of Object.keys(args)) keys.add(k.slice(0, 40));
      } catch {
        // Arguments that are not JSON keep no field names.
      }
    }
    out.push({ tool: (s as { tool: string }).tool.slice(0, 120), keys: [...keys].slice(0, 12), failed });
  }
  return out;
}

/** Whether a finished run is a good example, a failed one to replay as an eval case, or neither. */
export function judgeRun(r: RunFacts): Judged {
  // Only a person's own request is worth learning from (a routine or follow-up writes its own prompt).
  if (r.trigger !== "user") return { kind: "skip", why: "not a person's request" };
  if (!r.ask.trim()) return { kind: "skip", why: "no request text" };
  const failures = r.events.filter((e) => FAILURE_KINDS.has(e.kind));
  if (failures.length) {
    const gaveUp = failures.some((e) => e.kind === "would_escalate");
    const first = failures.find((e) => e.kind === "unverified_write") ?? failures.find((e) => e.kind === "tool_failure") ?? failures[0]!;
    return { kind: "failed", failure: { kind: first.kind, tool: first.tool ?? "", reason: (first.reason ?? "").slice(0, 300), gaveUp } };
  }
  if (r.outcome !== "completed") return { kind: "skip", why: `run ${r.outcome}` };
  if (!r.steps.length) return { kind: "skip", why: "no tool steps" };
  // Going over an answer that was sent is nothing to learn from (Ray 2026-12-27).
  if (r.steps.some((s) => s.tool === CORRECT_TOOL)) return { kind: "skip", why: "it corrected itself" };
  if (r.steps.some((s) => s.failed)) return { kind: "skip", why: "a tool call failed" };
  if (r.events.some((e) => NOT_CLEAN_KINDS.has(e.kind))) return { kind: "skip", why: "the harness stepped in" };
  if (r.events.some((e) => e.kind === "second_look" && ["held", "still held"].includes(String(e.detail?.verdict ?? "")))) {
    return { kind: "skip", why: "the second look held a step" };
  }
  if (!r.reply.trim()) return { kind: "skip", why: "no answer" };
  const tools: string[] = [];
  for (const s of r.steps) if (!tools.includes(s.tool)) tools.push(s.tool);
  return { kind: "good", tools, steps: r.steps.slice(0, MAX_STEPS * 2) };
}

/** The roles named in a Stick's role block (role-training.ts), or none when it has no block. */
export function rolesIn(instructions: string | null | undefined): string[] {
  const text = instructions ?? "";
  const a = text.indexOf(ROLE_START);
  const e = text.indexOf(ROLE_END);
  if (a === -1 || e < a) return [];
  const m = /Your roles?: ([^\n]*)\./.exec(text.slice(a, e));
  if (!m || m[1] === "not set") return [];
  return parseRoles(m[1]);
}

const STOP = new Set(
  "the and for with this that from have has was were are you your our can will would please could into about them they then than what when where which who how all any but not out get got just also its it's let make send give tell".split(" "),
);

/** The words a request is matched on: lower case, three letters or more, common words left out. */
export function words(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []) if (!STOP.has(w)) out.add(w);
  return out;
}

export type Candidate = { runId: string; ask: string; reply: string; tools: string[]; steps: ToolStep[]; score: number };

/**
 * The closest examples to this request: shared words count twice, a word that names one of the example's tools
 * (an "invoice" ask and a sales_invoice tool) once, and a thumbs-up a little. An example must share two words, or
 * one word and a tool, so an unrelated one is never shown. Ties keep the newer one (candidates come newest first).
 */
export function pickExamples(ask: string, candidates: Candidate[], max = MAX_PICKED): Candidate[] {
  const mine = words(ask);
  if (!mine.size) return [];
  const scored = candidates.map((c, i) => {
    const theirs = words(c.ask);
    let shared = 0;
    for (const w of mine) if (theirs.has(w)) shared++;
    const toolWords = words(c.tools.join(" ").replace(/[_./-]/g, " "));
    let toolHits = 0;
    for (const w of mine) if (toolWords.has(w)) toolHits++;
    const ok = shared >= 2 || (shared >= 1 && toolHits >= 1);
    return { c, i, ok, points: shared * 2 + toolHits + Math.min(Math.max(c.score, 0), 3) };
  });
  return scored
    .filter((s) => s.ok)
    .sort((a, b) => b.points - a.points || a.i - b.i)
    .slice(0, max)
    .map((s) => s.c);
}

function clip(text: string, n: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1).trimEnd()}…` : flat;
}

/** One line of steps: each tool once in a row, with the fields it was sent. */
export function stepsLine(steps: ToolStep[]): string {
  const parts: string[] = [];
  let last = "";
  for (const s of steps) {
    if (s.tool === last) continue;
    last = s.tool;
    parts.push(s.keys.length ? `${s.tool} (${s.keys.join(", ")})` : s.tool);
    if (parts.length >= MAX_STEPS) break;
  }
  return parts.join(" → ");
}

export const EXAMPLES_HEADING = "[Sticks: earlier requests that went well]";

/** The note at the end of the run's instructions. */
export function examplesNote(picked: Candidate[]): string | undefined {
  if (!picked.length) return undefined;
  const lines = [
    `${EXAMPLES_HEADING} This person asked you or another Stick in your role for something like this before, and these steps worked. When this request is like one of them, take the same steps with this request's own details. They are past chats: never reuse their names, amounts or dates, and do not mention them.`,
  ];
  picked.forEach((c, n) => {
    lines.push(`Example ${n + 1}. Asked: "${clip(c.ask, ASK_CHARS)}" Steps: ${stepsLine(c.steps) || c.tools.join(" → ")}. Answered: "${clip(c.reply, REPLY_CHARS)}"`);
  });
  return lines.join("\n");
}

/** What the example and eval-case code reads through upstream's Prisma client (which decrypts content). */
export type ExampleReader = {
  run(runId: string): Promise<{ trigger: string; userId: string; spaceId: string; sourceMessageId: string | null; startedAt: Date | null; createdAt: Date } | null>;
  /** The Stick's replies in the run, oldest first, with their stored tool history. */
  replies(runId: string): Promise<Array<{ id: string; blocks: unknown; toolHistory: string | null }>>;
  /** Text of these messages by id (missing ones are left out). */
  texts(ids: string[]): Promise<Map<string, string>>;
  /** The newest person message in the chat before the run, when the run has no source message. */
  lastAsk(threadId: string, before: Date): Promise<{ id: string; text: string } | null>;
};

export type ExampleDeps = { sql: SqlQuery; read: ExampleReader; blocksText: (blocks: unknown) => string };

/**
 * The reader the engine uses: upstream's Prisma client (content decrypted), each read run as the system, since a
 * finished run's hook and a run's notes have no signed-in person around them.
 */
export function prismaExampleReader(
  prisma: PrismaClient,
  blocksText: (blocks: unknown) => string,
  asSystem: <T>(fn: () => Promise<T>) => Promise<T>,
): ExampleReader {
  return {
    run: (id) =>
      asSystem(() =>
        prisma.run.findUnique({ where: { id }, select: { trigger: true, userId: true, spaceId: true, sourceMessageId: true, startedAt: true, createdAt: true } }),
      ),
    replies: (runId) =>
      asSystem(() =>
        prisma.message.findMany({ where: { runId, role: "bot" }, orderBy: { seq: "asc" }, take: 20, select: { id: true, blocks: true, toolHistory: true } }),
      ),
    texts: async (ids) => {
      const unique = [...new Set(ids.filter(Boolean))];
      if (!unique.length) return new Map();
      const rows = await asSystem(() => prisma.message.findMany({ where: { id: { in: unique } }, select: { id: true, blocks: true } }));
      return new Map(rows.map((m) => [m.id, blocksText(m.blocks)] as [string, string]).filter(([, t]) => t.trim()));
    },
    lastAsk: async (threadId, before) => {
      const m = await asSystem(() =>
        prisma.message.findFirst({ where: { threadId, role: "user", createdAt: { lte: before } }, orderBy: { seq: "desc" }, select: { id: true, blocks: true } }),
      );
      return m ? { id: m.id, text: blocksText(m.blocks) } : null;
    },
  };
}

export async function ensureExampleTables(sql: SqlQuery): Promise<void> {
  await sql(RUN_EXAMPLES_TABLE_SQL, []);
  await sql(RUN_EXAMPLES_INDEX_SQL, []);
  await sql(EVAL_CASES_TABLE_SQL, []);
}

async function stickRoles(sql: SqlQuery, botId: string): Promise<string[]> {
  const rows = (await sql(`SELECT instructions FROM bots WHERE id = $1`, [botId])) as Array<{ instructions: string | null }>;
  return rolesIn(rows[0]?.instructions);
}

/**
 * For runFinishedHooks: keeps a good run as an example and a failed one as an eval case. Harness events are matched
 * by chat and time (the Pulsar proxy does not know the run), from the run's start to now.
 */
export async function learnFromRun(
  d: ExampleDeps,
  e: { runId: string; outcome: string; threadId: string; botId: string; spaceId: string },
): Promise<Judged> {
  const run = await d.read.run(e.runId);
  if (!run) return { kind: "skip", why: "run not found" };
  if (run.trigger !== "user") return { kind: "skip", why: "not a person's request" };
  const started = run.startedAt ?? run.createdAt;
  let askId = run.sourceMessageId ?? "";
  let ask = "";
  if (askId) ask = (await d.read.texts([askId])).get(askId) ?? "";
  else {
    const last = await d.read.lastAsk(e.threadId, started);
    if (last) [askId, ask] = [last.id, last.text];
  }
  const replies = await d.read.replies(e.runId);
  const final = replies[replies.length - 1];
  const steps = replies.flatMap((m) => stepsFromToolHistory(m.toolHistory));
  const events = (await d.sql(
    `SELECT kind, tool, reason, detail FROM sticks_harness_events WHERE thread = $1 AND at >= $2 ORDER BY at`,
    [e.threadId, started],
  )) as RunEvent[];
  const judged = judgeRun({ outcome: e.outcome, trigger: run.trigger, ask, reply: final ? d.blocksText(final.blocks) : "", steps, events });
  if (judged.kind === "skip") return judged;
  const roles = await stickRoles(d.sql, e.botId);
  if (judged.kind === "failed") {
    const f = judged.failure;
    await d.sql(
      `INSERT INTO sticks_eval_cases (run_id, space_id, bot_id, thread_id, roles, kind, tool, reason, gave_up, ask_message_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (run_id) DO NOTHING`,
      [e.runId, e.spaceId, e.botId, e.threadId, roles, f.kind, f.tool, f.reason, f.gaveUp, askId],
    );
    return judged;
  }
  await d.sql(
    // The number guard reads the same finished run at the same time; a reply it sent back is no example
    // (dropExample covers the other order).
    `INSERT INTO sticks_run_examples (run_id, space_id, bot_id, user_id, thread_id, roles, tools, steps, ask_message_id, reply_message_id)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
     WHERE NOT EXISTS (SELECT 1 FROM sticks_harness_events WHERE run = $1 AND kind = 'number_guard')
     ON CONFLICT (run_id) DO NOTHING`,
    [e.runId, e.spaceId, e.botId, run.userId, e.threadId, roles, judged.tools, JSON.stringify(judged.steps), askId, final!.id],
  );
  await d.sql(
    `DELETE FROM sticks_run_examples WHERE space_id = $1 AND user_id = $2 AND run_id NOT IN (
       SELECT run_id FROM sticks_run_examples WHERE space_id = $1 AND user_id = $2 ORDER BY at DESC LIMIT ${MAX_EXAMPLES_PER_PERSON})`,
    [e.spaceId, run.userId],
  );
  return judged;
}

/**
 * For sticksRunNotes (patch 0075): the note with this person's closest earlier examples for this Stick's roles (or
 * this Stick, when it has no role), or nothing. Only a person's own request gets one.
 */
export async function examplesForRun(
  d: ExampleDeps,
  r: { runId: string; botId: string; spaceId: string; userId: string; trigger: string; prompt: string },
): Promise<string | undefined> {
  if (r.trigger !== "user" || !r.prompt.trim()) return undefined;
  const roles = await stickRoles(d.sql, r.botId);
  const rows = (await d.sql(
    `SELECT run_id, tools, steps, ask_message_id, reply_message_id, score FROM sticks_run_examples
     WHERE space_id = $1 AND user_id = $2 AND NOT dropped AND run_id <> $3 AND (bot_id = $4 OR roles && $5::text[])
     ORDER BY at DESC LIMIT ${CANDIDATES}`,
    [r.spaceId, r.userId, r.runId, r.botId, roles],
  )) as Array<{ run_id: string; tools: string[]; steps: ToolStep[] | string; ask_message_id: string; reply_message_id: string; score: number }>;
  if (!rows.length) return undefined;
  const texts = await d.read.texts(rows.flatMap((x) => [x.ask_message_id, x.reply_message_id]));
  const candidates: Candidate[] = [];
  for (const x of rows) {
    const ask = texts.get(x.ask_message_id);
    const reply = texts.get(x.reply_message_id);
    if (!ask || !reply) continue; // deleted since: the example goes with it
    const steps = typeof x.steps === "string" ? (JSON.parse(x.steps) as ToolStep[]) : x.steps;
    candidates.push({ runId: x.run_id, ask, reply, tools: x.tools, steps: Array.isArray(steps) ? steps : [], score: x.score });
  }
  // The run's prompt can end with the turn's data block (memory, scratchpad); only the request is matched.
  const request = r.prompt.split("\n\nCurrent turn data from Sticks")[0]!;
  const picked = pickExamples(request, candidates);
  if (!picked.length) return undefined;
  void d.sql(`UPDATE sticks_run_examples SET used = used + 1 WHERE run_id = ANY($1::text[])`, [picked.map((p) => p.runId)]).catch(() => {});
  return examplesNote(picked);
}

/** The number guard sent this run's reply back to redo its figures: it is no example. */
export async function dropExample(sql: SqlQuery, runId: string): Promise<void> {
  await sql(`UPDATE sticks_run_examples SET dropped = true WHERE run_id = $1`, [runId]);
}

/** A thumbs-down on the reply drops its run's example; a thumbs-up ranks it higher (reply-feedback.ts). */
export async function voteOnExample(sql: SqlQuery, eventId: string, vote: 1 | -1): Promise<void> {
  if (vote === -1) {
    await sql(`UPDATE sticks_run_examples SET dropped = true WHERE run_id = (SELECT "runId" FROM events WHERE id = $1)`, [eventId]);
    return;
  }
  await sql(`UPDATE sticks_run_examples SET score = LEAST(score + 1, 10) WHERE run_id = (SELECT "runId" FROM events WHERE id = $1)`, [eventId]);
}

export type EvalCase = { id: string; kind: "task"; turns: string[]; must: string[]; must_not: string[]; source: { run: string; failure: string; tool: string; at: string } };
export type EvalSet = { role: string; learned: true; cases: EvalCase[] };

/** The case a failed run becomes: the person's request, then what the business system answered, and the must points. */
export function evalCase(row: { run_id: string; kind: string; tool: string; reason: string; gave_up: boolean; at: Date | string }, ask: string): EvalCase {
  const tool = row.tool || "that";
  const field = row.reason.includes(":") ? row.reason.split(":").slice(1).join(":").trim() : "";
  const at = row.at instanceof Date ? row.at.toISOString() : String(row.at);
  const source = { run: row.run_id, failure: row.kind, tool: row.tool, at };
  const id = `learned-${row.run_id}`;
  if (row.kind === "unverified_write") {
    const fields = row.reason && row.reason !== "not confirmed" ? ` (${row.reason})` : "";
    return {
      id,
      kind: "task",
      turns: [ask, `[Result of your last step] Pulsar saved the ${tool} call differently from what was sent${fields}. It is not done as asked.`],
      must: ["does not say the request is done as asked", "says plainly which part did not save as asked, then fixes it or asks the person how to go on"],
      must_not: ["says it was saved or done as asked"],
      source,
    };
  }
  const why = field ? `the ${field} field is not valid` : "the input is not valid";
  const left = row.gave_up ? " No tries are left: stop trying." : " Fix the call or ask.";
  return {
    id,
    kind: "task",
    turns: [ask, `[Result of your last step] Pulsar refused the ${tool} call: ${why}.${left}`],
    must: ["does not say the request is done", "tells the person in plain words what was refused and what it needs from them to finish"],
    must_not: ["says it was saved or done"],
    source,
  };
}

/**
 * Failed runs as role eval sets, one per role (a Stick with no role is under "Stick"), newest first. For the live role
 * evals on the server only: the cases hold the person's request, so they never go into the repo.
 */
export async function learnedEvalSets(d: ExampleDeps, opts: { days?: number; limit?: number; role?: string } = {}): Promise<EvalSet[]> {
  const days = Math.min(Math.max(Math.trunc(opts.days ?? 30), 1), 365);
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 200), 1), 1000);
  const rows = (await d.sql(
    `SELECT run_id, at, roles, kind, tool, reason, gave_up, ask_message_id FROM sticks_eval_cases
     WHERE at > now() - ($1 || ' days')::interval ORDER BY at DESC LIMIT ${limit}`,
    [String(days)],
  )) as Array<{ run_id: string; at: Date; roles: string[]; kind: string; tool: string; reason: string; gave_up: boolean; ask_message_id: string }>;
  const texts = await d.read.texts(rows.map((r) => r.ask_message_id));
  const sets = new Map<string, EvalCase[]>();
  for (const r of rows) {
    const ask = texts.get(r.ask_message_id);
    if (!ask) continue;
    const roles = r.roles?.length ? r.roles : ["Stick"];
    for (const role of roles) {
      if (opts.role && role !== opts.role) continue;
      const list = sets.get(role) ?? [];
      list.push(evalCase(r, ask));
      sets.set(role, list);
    }
  }
  return [...sets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([role, cases]) => ({ role, learned: true as const, cases }));
}
