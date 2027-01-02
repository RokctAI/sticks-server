// A card waits once (Ray 2027-01-02, agent queue item 1330: "This is the fifth time he has sent it"). A Stick whose card waits holds
// nothing up: each time another Stick handed it the same work, it started afresh and put the same question up again, with a new
// notification and a new message to the owner each time. So before a card goes up in work that nobody is watching (patch 0168):
//
// - the same question waits already: no second card, and the Stick hears that it waits;
// - it is a change of the same teammate in other words: the older card is closed and the newer one takes its place, without a
//   second notice. A waiting card is never changed in place, or a yes could go to words nobody read.
//
// Cards that were put up twice before this are tidied the same way, the newest stays (tidyCards).
//
// A change of a teammate came twice all the same (Ray 2027-01-02: "Yes, it came again"), in two ways. A yes that is typed in the chat
// closes no card, so the Stick started afresh and put the change up once more; and the chief's card and HR's for one and the same Stick
// were never held against each other, the second still waited after the first had its yes. So for that step alone (patch 0174):
//
// - all the cards of one owner for that teammate count as one, whichever Stick put them up, and in the owner's own chat too;
// - a plain typed yes, written in the same chat after the card, is the answer to it. Nothing else typed ever is, and no other card;
// - once the change is made, whatever else waits for the same teammate is closed: it was written against words that are gone.
import type { RealtimeFanout } from "../../../packages/adapter-kit/src/index.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { THREAD_LOCK_TRANSACTION_OPTIONS, withTransactionRetry } from "../../../packages/db/src/database/transaction-retry.ts";
import { contentEncryptionOf } from "../../../packages/db/src/encryption/content-encryption.ts";
import { clearEndedRunState } from "../../../packages/db/src/runs/run-secrets.ts";
import { publishSpaceChange } from "../../../packages/db/src/spaces/space-changes.ts";
import { notifyRealtime } from "../../../packages/db/src/threads/event-stream.ts";
import { appendEventInTransaction } from "../../../packages/db/src/threads/events.ts";
import { changeMessageBlocks, storedMessageBlocks } from "../../../packages/db/src/threads/message-blocks.ts";
import { isMap, openBlock, words } from "./home.js";
import { QUESTION_SCAN } from "./unanswerable-waits.js";

export const ALREADY_WAITS =
  "Your card for exactly this waits for the person already, in your chat and on their Home under \"See what they need\". It stays there by itself, so no second one was sent. " +
  "Don't ask again and don't try it another way. End now with one short line: that the card waits for their yes.";
export const REPLACED = "Replaced by a newer card";
export const DONE_MEANWHILE = "Not needed any more: it was changed meanwhile";
export const YES_TAKEN =
  "The person's typed yes was taken as the answer to your card, and the change is being made now by itself. Don't make it again. End with one short line: that it is on its way.";
export const OTHER_WAITS =
  "A card for a change of this same Stick waits for the person already, in a Stick's chat and on their Home under \"See what they need\". It stays there, so no second one was sent. " +
  "Say in one short line that the change waits for their tap on that card. Don't try it another way.";

const CHANGE = "set_child_instructions";
const YES = /^(?:(?:yes|yep|yeah|yup|ja|sure|approved?|allow|go ahead|do it|please do|apply(?: now)?)(?: (?:it|that|this|please|now|ok|okay|do|change|go ahead|approve|her|him|them))*|(?:ok|okay) (?:yes|do it|go ahead|sure))$/i;
/** A yes and nothing else. "ok" alone isn't one: it is also how people end a chat. Pure; tested. */
export const plainYes = (text: string): boolean => YES.test(text.replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim());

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
export type OpenCardDeps = {
  prisma: PrismaClient;
  realtime: RealtimeFanout;
  asSystem: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Upstream's own answer to a card, as the person. */
  answer: (input: { spaceId: string; threadId: string; runId: string; messageId: string; answeredByUserId: string; answer: string }) => Promise<boolean>;
  /** From when on a yes that this person typed counts; "never" while only a press on their phone does (held-sign-ins.ts). */
  typedCounts?: (userId: string) => Promise<Date | "never" | undefined>;
  log?: (line: string) => void;
};

/** The cards for a step that wait now, oldest first: of one Stick, of one business, or what was handed over in any. */
async function openCards(prisma: PrismaClient, where: { botId?: string; userId?: string; spaceId?: string }): Promise<OpenCard[]> {
  const runs = await prisma.run.findMany({
    where: { ...where, status: "waiting_input", ...(where.botId || where.spaceId ? {} : { trigger: { in: BY_OTHERS as never } }) },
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
export async function closeReplaced(d: OpenCardDeps, c: OpenCard, answer = REPLACED): Promise<boolean> {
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
      const edited = changeMessageBlocks(message as never, (b) => (b.kind === "ask" && b.status !== "answered" ? { ...b, status: "answered", answer, answeredAt: now.toISOString() } : b));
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

type Asked = { stick: string; run: string; kind: string; request: unknown; ownerStarted: boolean };
type Waits = { told: string } | { replaced: true } | undefined;
type RunRow = { userId: string; botId: string; spaceId: string; threadId: string; trigger: string; sourceMessageId: string | null };

/**
 * What the owner wrote last to a run of theirs, in the app. Written while the Stick was at work it waits, and comes as a run of its own
 * ("follow_up") or goes into the one that is running (a steering message).
 */
async function lastSaid(prisma: PrismaClient, runId: string, run: RunRow) {
  if (run.trigger !== "user" && run.trigger !== "follow_up") return undefined;
  const added = await prisma.steeringMessage.findMany({ where: { runId, botId: run.botId, userId: run.userId, originTrigger: null }, include: { message: true } });
  const first = run.sourceMessageId ? await prisma.message.findUnique({ where: { id: run.sourceMessageId } }) : null;
  const last = [...(first ? [first] : []), ...added.map((a) => a.message)].sort((a, b) => a.seq - b.seq).at(-1);
  return last && last.role === "user" && last.authorUserId === run.userId ? last : undefined;
}

/** A change of a teammate that is about to be asked: every card of this owner for the same one counts, whoever put it up. */
async function changeWaits(d: OpenCardDeps, asked: Asked, run: RunRow): Promise<Waits> {
  const open = (await openCards(d.prisma, { spaceId: run.spaceId, userId: run.userId })).filter((c) => c.run !== asked.run && c.kind === CHANGE && sameTeammate(CHANGE, c.request, asked.request));
  if (!open.length) return undefined;
  if (!asked.ownerStarted) {
    if (open.some((c) => sameRequest(c.request, asked.request))) return { told: ALREADY_WAITS };
    // The one that the person asked for themselves goes first.
    if (open.some((c) => !BY_OTHERS.includes(c.trigger))) return { told: OTHER_WAITS };
  } else {
    const said = await lastSaid(d.prisma, asked.run, run);
    if (said && plainYes(storedMessageBlocks(said as never).map((b) => (b.kind === "text" ? b.text : "?")).join(" "))) {
      const counts = await d.typedCounts?.(run.userId);
      if (counts === "never" || (counts && said.createdAt < counts)) return { told: OTHER_WAITS };
      const mine = open.filter((c) => c.thread === run.threadId && c.stick === asked.stick && c.at < said.createdAt).at(-1);
      if (!mine) return { told: OTHER_WAITS };
      const given = await d.answer({ spaceId: mine.space, threadId: mine.thread, runId: mine.run, messageId: mine.message, answeredByUserId: run.userId, answer: "allow" });
      return { told: given ? YES_TAKEN : OTHER_WAITS };
    }
    if (open.some((c) => sameRequest(c.request, asked.request))) return { told: OTHER_WAITS };
  }
  let replaced = false;
  for (const c of open) replaced = (await closeReplaced(d, c)) || replaced;
  return replaced && !asked.ownerStarted ? { replaced: true } : undefined;
}

/** For sticksTeammateJob.changed (patch 0174): a change was made, so no other card for the same teammate waits on. Returns how many were closed. */
export const closeOthersOn = (d: OpenCardDeps, teammateId: string): Promise<number> =>
  d.asSystem(async () => {
    const bot = await d.prisma.bot.findUnique({ where: { id: teammateId }, select: { spaceId: true } });
    if (!bot) return 0;
    let closed = 0;
    for (const c of await openCards(d.prisma, { spaceId: bot.spaceId })) {
      if (c.kind === CHANGE && teammate(c.request) === teammateId && (await closeReplaced(d, c, DONE_MEANWHILE))) closed++;
    }
    return closed;
  });

/** For sticksBeforeAsk.waits (patch 0168): what to do with a card that is about to go up. */
export const cardWaits = (d: OpenCardDeps, asked: Asked): Promise<Waits> =>
  d.asSystem(async () => {
    // In the owner's own chat every other step asks as it always did.
    if (asked.ownerStarted && asked.kind !== CHANGE) return undefined;
    const run = await d.prisma.run.findUnique({ where: { id: asked.run }, select: { userId: true, botId: true, spaceId: true, threadId: true, trigger: true, sourceMessageId: true } });
    if (!run || run.botId !== asked.stick) return undefined;
    if (asked.kind === CHANGE) return changeWaits(d, asked, run);
    const open = (await openCards(d.prisma, { botId: asked.stick, userId: run.userId })).filter((c) => c.run !== asked.run && c.kind === asked.kind);
    if (open.some((c) => sameRequest(c.request, asked.request))) return { told: ALREADY_WAITS };
    let replaced = false;
    // Never one that the person asked for in this chat themselves.
    for (const c of open.filter((x) => BY_OTHERS.includes(x.trigger) && sameTeammate(asked.kind, x.request, asked.request))) replaced = (await closeReplaced(d, c)) || replaced;
    return replaced ? { replaced: true } : undefined;
  });

/** Of cards on the same step of the same Stick for the same teammate, or on a change of that teammate by any Stick, the newest stays. Returns how many were closed. */
export const tidyCards = (d: OpenCardDeps): Promise<number> =>
  d.asSystem(async () => {
    const newestFirst = (await openCards(d.prisma, {})).reverse();
    const kept: OpenCard[] = [];
    let closed = 0;
    for (const c of newestFirst) {
      const older = kept.some((k) => (k.stick === c.stick || c.kind === CHANGE) && k.user === c.user && k.kind === c.kind && sameTeammate(c.kind, k.request, c.request));
      if (!older) kept.push(c);
      else if (await closeReplaced(d, c)) closed++;
    }
    if (closed) d.log?.(`closed ${closed} cards that a newer one stands for`);
    return closed;
  });
