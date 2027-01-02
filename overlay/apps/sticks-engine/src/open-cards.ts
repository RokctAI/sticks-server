// A card waits once (Ray 2027-01-02, agent queue item 1330: "This is the fifth time he has sent it"). A Stick whose card waits holds
// nothing up: each time another Stick handed it the same work, it started afresh and put the same question up again, with a new
// notification and a new message to the owner each time. So before a card goes up in work that nobody is watching (patch 0168):
//
// - the same question waits already: no second card, and the Stick hears that it waits;
// - it is a change of the same teammate in other words: the older card is closed and the newer one takes its place, without a
//   second notice. A waiting card is never changed in place, or a yes could go to words nobody read.
//
// Cards that were put up twice before this are tidied the same way, the newest stays (tidyCards). No answer is ever given here.
import type { RealtimeFanout } from "../../../packages/adapter-kit/src/index.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { THREAD_LOCK_TRANSACTION_OPTIONS, withTransactionRetry } from "../../../packages/db/src/database/transaction-retry.ts";
import { contentEncryptionOf } from "../../../packages/db/src/encryption/content-encryption.ts";
import { clearEndedRunState } from "../../../packages/db/src/runs/run-secrets.ts";
import { publishSpaceChange } from "../../../packages/db/src/spaces/space-changes.ts";
import { notifyRealtime } from "../../../packages/db/src/threads/event-stream.ts";
import { appendEventInTransaction } from "../../../packages/db/src/threads/events.ts";
import { changeMessageBlocks } from "../../../packages/db/src/threads/message-blocks.ts";
import { isMap, openBlock, words } from "./home.js";
import { QUESTION_SCAN } from "./unanswerable-waits.js";

export const ALREADY_WAITS =
  "Your card for exactly this waits for the person already, in your chat and on their Home under \"See what they need\". It stays there by itself, so no second one was sent. " +
  "Don't ask again and don't try it another way. End now with one short line: that the card waits for their yes.";
export const REPLACED = "Replaced by a newer card";

/** Steps that are about one teammate: a newer card on the same one stands for the older. */
const ABOUT_ONE = new Set(["set_child_instructions", "list_fleet", "schedule_list"]);
/** Work that nobody is watching, where the same job can come twice. */
const BY_OTHERS = ["bot_message", "routine", "tickets"];
const MAX_CARDS = 500;

const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : isMap(v) ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, sorted(v[k])])) : v;
/** Pure; tested. */
export const sameRequest = (a: unknown, b: unknown): boolean => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
/** The teammate a step is about, by id or else by name; "" where it names none. */
const teammate = (request: unknown): string => (isMap(request) ? words(request.botId) || words(request.bot_id) || words(request.bot_name) : "");
export const sameTeammate = (kind: string, a: unknown, b: unknown): boolean => ABOUT_ONE.has(kind) && teammate(a) !== "" && teammate(a) === teammate(b);

export type OpenCard = { run: string; message: string; space: string; thread: string; stick: string; user: string; at: Date; trigger: string; kind: string; request: unknown };
export type OpenCardDeps = { prisma: PrismaClient; realtime: RealtimeFanout; asSystem: <T>(fn: () => Promise<T>) => Promise<T>; log?: (line: string) => void };

/** The cards for a step that wait now, oldest first: of one Stick, or of every Stick. */
async function openCards(prisma: PrismaClient, where: { botId?: string; userId?: string }): Promise<OpenCard[]> {
  const runs = await prisma.run.findMany({
    where: { ...where, status: "waiting_input", ...(where.botId ? {} : { trigger: { in: BY_OTHERS as never } }) },
    orderBy: { updatedAt: "asc" },
    take: MAX_CARDS,
    select: { id: true, spaceId: true, threadId: true, botId: true, userId: true, trigger: true },
  });
  const cards: OpenCard[] = [];
  for (const r of runs) {
    await contentEncryptionOf(prisma)?.ring.all(r.spaceId);
    const messages = await prisma.message.findMany({ where: { runId: r.id, role: "bot" }, orderBy: { seq: "desc" }, take: QUESTION_SCAN, select: { id: true, blocks: true, createdAt: true } });
    for (const m of messages) {
      const open = openBlock(m.blocks);
      if (!open) continue;
      const effect = words(open.block.approvalEffectId);
      const step = effect ? await prisma.externalEffect.findFirst({ where: { id: effect, runId: r.id, status: "intended" }, select: { kind: true, request: true } }) : null;
      if (step) cards.push({ run: r.id, message: m.id, space: r.spaceId, thread: r.threadId, stick: r.botId, user: r.userId, at: m.createdAt, trigger: r.trigger, kind: step.kind, request: step.request });
      break;
    }
  }
  return cards.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** Closes a card that a newer one stands for. False when it was answered meanwhile. Nothing goes back to whoever handed the work over. */
export async function closeReplaced(d: OpenCardDeps, c: OpenCard): Promise<boolean> {
  const seq = await withTransactionRetry(() =>
    d.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${c.thread} FOR NO KEY UPDATE`;
      const now = new Date();
      const ended = await tx.run.updateMany({
        where: { id: c.run, status: "waiting_input" },
        data: { status: "completed", completedAt: now, leaseOwner: null, leaseExpiresAt: null, botOutcomeReturnedAt: now },
      });
      if (ended.count !== 1) return undefined;
      // Also takes the step itself off: nobody can say yes to it any more.
      await clearEndedRunState(tx as never, [c.run]);
      await tx.attempt.updateMany({ where: { runId: c.run, status: { in: ["running", "waiting_input"] } }, data: { status: "cancelled", finishedAt: now } });
      const run = await tx.run.findUniqueOrThrow({ where: { id: c.run }, select: { taskId: true } });
      await tx.task.updateMany({ where: { id: run.taskId, status: { in: ["queued", "running", "waiting_input"] } }, data: { status: "completed" } });
      const message = await tx.message.findUniqueOrThrow({ where: { id: c.message } });
      const edited = changeMessageBlocks(message as never, (b) => (b.kind === "ask" && b.status !== "answered" ? { ...b, status: "answered", answer: REPLACED, answeredAt: now.toISOString() } : b));
      if (!edited) return 0;
      await tx.message.update({ where: { id: c.message }, data: { blocks: edited.stored } });
      const ev = await appendEventInTransaction(tx, {
        spaceId: c.space,
        threadId: c.thread,
        botId: c.stick,
        type: "thread.message.updated",
        runId: c.run,
        payload: { messageId: c.message, role: "bot", blocks: edited.blocks },
      } as never);
      return ev.seq;
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
  if (seq === undefined) return false;
  if (seq) await notifyRealtime(d.realtime, c.thread, seq);
  await publishSpaceChange(d.realtime, c.space, "runs");
  return true;
}

/** For sticksBeforeAsk.waits (patch 0168): what to do with a card that is about to go up. */
export const cardWaits = (d: OpenCardDeps, asked: { stick: string; run: string; kind: string; request: unknown }): Promise<{ told: string } | { replaced: true } | undefined> =>
  d.asSystem(async () => {
    const run = await d.prisma.run.findUnique({ where: { id: asked.run }, select: { userId: true, botId: true } });
    if (!run || run.botId !== asked.stick) return undefined;
    const open = (await openCards(d.prisma, { botId: asked.stick, userId: run.userId })).filter((c) => c.run !== asked.run && c.kind === asked.kind);
    if (open.some((c) => sameRequest(c.request, asked.request))) return { told: ALREADY_WAITS };
    let replaced = false;
    // Never one that the person asked for in this chat themselves.
    for (const c of open.filter((x) => BY_OTHERS.includes(x.trigger) && sameTeammate(asked.kind, x.request, asked.request))) replaced = (await closeReplaced(d, c)) || replaced;
    return replaced ? { replaced: true } : undefined;
  });

/** Of cards on the same step of the same Stick for the same teammate, the newest stays. Returns how many were closed. */
export const tidyCards = (d: OpenCardDeps): Promise<number> =>
  d.asSystem(async () => {
    const newestFirst = (await openCards(d.prisma, {})).reverse();
    const kept: OpenCard[] = [];
    let closed = 0;
    for (const c of newestFirst) {
      const older = kept.some((k) => k.stick === c.stick && k.user === c.user && k.kind === c.kind && sameTeammate(c.kind, k.request, c.request));
      if (!older) kept.push(c);
      else if (await closeReplaced(d, c)) closed++;
    }
    if (closed) d.log?.(`closed ${closed} cards that a newer one stands for`);
    return closed;
  });
