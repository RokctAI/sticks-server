// Waiting runs nobody can answer (queue item 29, from the stability check of 12 Dec). A run that waits for the person
// (status waiting_input) is answered through its newest open question: buttons, a typed answer, a login, or its
// question text answered by typing in the chat. When a run waits with no open question at all, or with one that
// shows nothing (no words, no buttons, no box), the Sticks app has no card to draw and the person has nothing to
// answer, so the run sits there for good: upstream never ends a plain question wait by itself.
// This check looks every 15 minutes at waiting runs older than ten minutes and ends each one that has nothing
// answerable the way upstream ends a stale wait (expireStuckRun): the run is cancelled, the chat gets upstream's own
// line "Stopped. This was still waiting for an answer.", and anything the person typed meanwhile starts a new run.
// A message it cannot read is never taken as "no question": that run is left alone.
import type { RealtimeFanout } from "../../../packages/adapter-kit/src/index.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { THREAD_LOCK_TRANSACTION_OPTIONS, withTransactionRetry } from "../../../packages/db/src/database/transaction-retry.ts";
import { contentEncryptionOf } from "../../../packages/db/src/encryption/content-encryption.ts";
import { expireStuckRun } from "../../../packages/db/src/runs/expire-stuck-run.ts";
import { publishSpaceChange } from "../../../packages/db/src/spaces/space-changes.ts";
import { notifyRealtime } from "../../../packages/db/src/threads/event-stream.ts";

/** A wait younger than this is left alone: its question may still be on its way. */
export const UNANSWERABLE_GRACE_MS = 10 * 60_000;
/** How often the check runs. */
export const UNANSWERABLE_EVERY_MS = 15 * 60_000;
/** How many of a run's newest messages are read for its open question (upstream's PENDING_ASK_SCAN). */
export const QUESTION_SCAN = 50;
/** At most this many waits are read per pass. */
const MAX_WAITS = 200;

/** answerable: something the person can tap or type. no_question: no open question. blank_question: one that shows
 *  nothing. unreadable: a message could not be read, so nothing is decided. */
export type WaitVerdict = "answerable" | "no_question" | "blank_question" | "unreadable";

type Block = Record<string, unknown>;
const filled = (v: unknown) => typeof v === "string" && v.trim().length > 0;
const isList = (v: unknown): v is unknown[] => Array.isArray(v) && v.length > 0;

/** Still open: not answered, not dismissed, no answer kept on it. */
function openAsk(b: Block): boolean {
  return b.kind === "ask" && b.status !== "answered" && b.dismissed !== true && !filled(b.answer);
}

/** An open question the person can answer: buttons, a box (typed, secret, login or code), the stuck card's values,
 *  or words that a typed reply in the chat answers. */
export function askIsAnswerable(b: Block): boolean {
  if (isList(b.actions)) return true;
  if (b.input != null || b.loginFields != null || b.credential != null || b.oneTimeCode != null) return true;
  if (b.stuck != null || b.outgoingDraft != null || b.tender != null) return true;
  return filled(b.text) || filled(b.detail);
}

/** The verdict for one waiting run, from its newest messages (newest first). The first open question decides, as in
 *  upstream (pendingAskIn): an older one behind it is not what the person is asked. */
export function waitVerdict(messages: ReadonlyArray<{ blocks: unknown }>): WaitVerdict {
  for (const m of messages) {
    if (!Array.isArray(m.blocks)) return "unreadable";
    for (const raw of m.blocks) {
      if (!raw || typeof raw !== "object") continue;
      const b = raw as Block;
      // A picker the person has not picked from yet is answered by a tap.
      if (b.kind === "choice" && !filled(b.answerId) && isList(b.options)) return "answerable";
      if (!openAsk(b)) continue;
      return askIsAnswerable(b) ? "answerable" : "blank_question";
    }
  }
  return "no_question";
}

/** Whether a wait is old enough to judge. */
export function pastGrace(updatedAt: Date, now: Date, graceMs = UNANSWERABLE_GRACE_MS): boolean {
  return now.getTime() - updatedAt.getTime() >= graceMs;
}

type Deps = {
  prisma: PrismaClient;
  realtime: RealtimeFanout;
  /** Runs a read or write as the system (row security). */
  asSystem: <T>(fn: () => Promise<T>) => Promise<T>;
  log?: (line: string) => void;
  /** Ends one wait; upstream's stale-wait end by default. Null when the run moved on. */
  expire?: (w: Wait, now: Date) => Promise<{ seq: number } | null>;
};

type Wait = { id: string; spaceId: string; threadId: string; updatedAt: Date };

function upstreamExpire(prisma: PrismaClient) {
  return (w: Wait, now: Date) =>
    withTransactionRetry(() =>
      prisma.$transaction(
        (tx) => expireStuckRun(tx, { runId: w.id, threadId: w.threadId, status: "waiting_input", updatedAt: w.updatedAt, now }),
        THREAD_LOCK_TRANSACTION_OPTIONS,
      ),
    );
}

export type Ended = { runId: string; verdict: Exclude<WaitVerdict, "answerable" | "unreadable"> };

/** One pass: ends every waiting run past the grace that has nothing answerable. Returns the runs it ended. */
export async function endUnanswerableWaits(deps: Deps, now = new Date()): Promise<Ended[]> {
  const { prisma, realtime, asSystem } = deps;
  const expire = deps.expire ?? upstreamExpire(prisma);
  const waits: Wait[] = await asSystem(() =>
    prisma.run.findMany({
      where: { status: "waiting_input", updatedAt: { lte: new Date(now.getTime() - UNANSWERABLE_GRACE_MS) } },
      orderBy: { updatedAt: "asc" },
      take: MAX_WAITS,
      select: { id: true, spaceId: true, threadId: true, updatedAt: true },
    }),
  );
  const ended: Ended[] = [];
  for (const w of waits) {
    try {
      await asSystem(async () => contentEncryptionOf(prisma)?.ring.all(w.spaceId));
      // By run, not by thread: a helper run's card can sit in the chat it was started from.
      const messages = await asSystem(() =>
        prisma.message.findMany({ where: { runId: w.id, role: "bot" }, orderBy: { seq: "desc" }, take: QUESTION_SCAN, select: { blocks: true } }),
      );
      const verdict = waitVerdict(messages);
      if (verdict === "answerable" || verdict === "unreadable") continue;
      const done = await asSystem(() => expire(w, now));
      // Null: the run moved on (answered, cancelled) since it was read.
      if (!done) continue;
      await notifyRealtime(realtime, w.threadId, done.seq);
      await publishSpaceChange(realtime, w.spaceId, "runs");
      ended.push({ runId: w.id, verdict });
      deps.log?.(`ended a wait nobody could answer: run ${w.id} (${verdict})`);
    } catch (error) {
      deps.log?.(`could not check waiting run ${w.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return ended;
}
