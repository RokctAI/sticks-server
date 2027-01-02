// The chat side of tender-asks.ts: the Stick's cards and lines are written straight to its chat, as the Stick,
// with no model turn. A card is a waiting run (trigger "routine"; sticks_tender_asks marks it as a card) holding one Accept/Decline ask, so the app shows
// it with its buttons like any other card; the ask-answer hook (patch 0052) takes the answer.
import type { RealtimeFanout } from "../../../packages/adapter-kit/src/index.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { contentEncryptionOf } from "../../../packages/db/src/encryption/content-encryption.ts";
import { notifyRealtime } from "../../../packages/db/src/threads/event-stream.ts";
import { appendEventInTransaction } from "../../../packages/db/src/threads/events.ts";
import { changeMessageBlocks, storedMessageBlocks } from "../../../packages/db/src/threads/message-blocks.ts";
import { createThreadMessageInTransaction } from "../../../packages/db/src/threads/messages.ts";
import { BY_ITSELF_SQL } from "./run-from.js";
import { TENDER_ACTIONS, type Lead, type PostedAsk, type TenderDetails } from "./tender-asks.js";

// Rakazo's run trigger is a closed enum (threads/get fails "Output validation failed" on any other value), so a card
// uses "routine": an unattended find, not a person's turn. sticks_tender_asks is what marks the run as a card.
export const TENDER_FIND_TRIGGER = "routine";
/** Cards written before that used "tender_find", which broke opening the lead's chat; fixed once at start. */
export const OLD_TENDER_FIND_TRIGGER = "tender_find";

type Deps = { prisma: PrismaClient; realtime: RealtimeFanout; enqueue: (runId: string) => Promise<void> };
/** The run's prompt for a tender card (the card has no model turn). */
const TENDER_TASK = "Tender find (posted without a model turn)";
/** What a card offers: its buttons and the run's prompt. json: the detail is JSON the app draws, not words. recommend false: no answer is the better one. */
export type AskCard = { actions: ReadonlyArray<{ id: string; label: string }>; task: string; json?: boolean; email?: DraftedEmail; recommend?: false };
/** An email on a card: the apps draw it whole as their Email card, and the website as its draft (upstream's outgoing draft). */
export type DraftedEmail = { to: string; subject: string; body: string };
const emailDraft = (e: DraftedEmail) => ({
  outgoingDraft: { source: "sticks", values: { kind: "email" as const, ...e }, keys: { to: "to", subject: "subject", body: "message" } },
});

async function threadOf(prisma: PrismaClient, botId: string): Promise<string | undefined> {
  const t = await prisma.thread.findFirst({ where: { botId }, select: { id: true } });
  return t?.id;
}

export function tenderAskStore(deps: Deps) {
  const { prisma, realtime } = deps;
  const keys = (spaceId: string) => contentEncryptionOf(prisma)?.ring.all(spaceId);

  async function fixOldTriggers(): Promise<number> {
    const r = await prisma.run.updateMany({ where: { trigger: OLD_TENDER_FIND_TRIGGER as never }, data: { trigger: TENDER_FIND_TRIGGER as never } });
    return r.count;
  }

  async function postMessage(lead: Lead, blocks: unknown[], waiting: boolean, prompt = TENDER_TASK): Promise<PostedAsk | undefined> {
    const threadId = lead.threadId ?? (await threadOf(prisma, lead.id));
    if (!threadId) return undefined;
    await keys(lead.spaceId);
    const done = await prisma.$transaction(async (tx) => {
      let runId: string | undefined;
      if (waiting) {
        const task = await tx.task.create({
          data: { spaceId: lead.spaceId, botId: lead.id, threadId, userId: lead.userId, prompt, status: "waiting_input" },
        });
        const run = await tx.run.create({
          data: { spaceId: lead.spaceId, botId: lead.id, threadId, taskId: task.id, userId: lead.userId, status: "waiting_input", trigger: TENDER_FIND_TRIGGER },
          select: { id: true },
        });
        runId = run.id;
      }
      const message = await createThreadMessageInTransaction(tx, { threadId, role: "bot", blocks: blocks as never, botId: lead.id, ...(runId ? { runId } : {}) });
      const ev = await appendEventInTransaction(tx, {
        spaceId: lead.spaceId,
        threadId,
        botId: lead.id,
        type: "thread.message.created",
        ...(runId ? { runId } : {}),
        payload: { messageId: message.id, role: "bot", blocks },
      } as never);
      return { runId: runId ?? "", messageId: message.id, seq: ev.seq, threadId };
    });
    await notifyRealtime(realtime, done.threadId, done.seq);
    return { runId: done.runId, messageId: done.messageId };
  }

  /** The unread dot goes when everything not read yet in this chat was a card taken back. */
  async function clearDot(threadId: string): Promise<void> {
    for (const read of await prisma.threadRead.findMany({ where: { threadId, unread: true } })) {
      const newer = await prisma.message.findMany({ where: { threadId, seq: { gt: read.lastReadSeq }, role: "bot" }, orderBy: { seq: "desc" }, take: 50 });
      const gone = (m: (typeof newer)[number]) => storedMessageBlocks(m as never).every((b) => b.kind === "text" && !b.text);
      if (newer.length === 50 || !newer.every(gone)) continue;
      // Only while nothing newer came in: a message that lands now keeps its dot.
      const upTo = (newer[0]?.seq ?? read.lastReadSeq) + 1;
      await prisma.threadRead.updateMany({ where: { threadId, userId: read.userId, lastReadSeq: read.lastReadSeq, thread: { nextMessageSeq: { lte: upTo } } }, data: { unread: false } });
    }
  }

  return {
    fixOldTriggers,
    /** A card of the caller's own blocks, one of them the ask (day-limit.ts). */
    postBlocks: (lead: Lead, blocks: unknown[], task: string) => postMessage(lead, blocks, true, task),
    /** A card with the tender's Accept/Decline, unless the caller names its own actions and task (refund-asks.ts). */
    postAsk: (lead: Lead, text: string, detail: string, tender?: TenderDetails, card?: AskCard) =>
      postMessage(
        lead,
        // A tender card is for the owner only: the Stick never sees it (patch 0066, Ray 2026-12-15). Refund cards stay visible.
        [{ kind: "ask", text, detail, ...(card?.json ? { detailFormat: "code" } : {}), ...(card?.email ? emailDraft(card.email) : {}), ...(card?.recommend === false ? { recommend: false } : {}), ...(tender ? { tender, displayOnly: true } : {}), status: "pending", actions: (card?.actions ?? TENDER_ACTIONS).map((a) => ({ ...a })) }],
        true,
        card?.task ?? TENDER_TASK,
      ),
    postNote: async (lead: Lead, text: string) => {
      await postMessage(lead, [{ kind: "text", text }], false);
    },
    /** `email`: the words the person sent, where they changed them on the card. */
    closeAsk: async (a: { runId: string; messageId: string; answer: string; email?: DraftedEmail }) => {
      const message = await prisma.message.findUnique({ where: { id: a.messageId } });
      const run = await prisma.run.findUnique({ where: { id: a.runId }, select: { spaceId: true, botId: true, threadId: true } });
      if (!message || !run) return;
      await keys(run.spaceId);
      const seq = await prisma.$transaction(async (tx) => {
        const edited = changeMessageBlocks(message as never, (b) => (b.kind === "ask" && b.status !== "answered" ? { ...b, status: "answered", answer: a.answer, answeredAt: new Date().toISOString(), ...(a.email ? emailDraft(a.email) : {}) } : b));
        await tx.run.updateMany({ where: { id: a.runId, status: "waiting_input" }, data: { status: "completed", completedAt: new Date() } });
        if (!edited) return undefined;
        await tx.message.update({ where: { id: a.messageId }, data: { blocks: edited.stored } });
        const ev = await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          type: "thread.message.updated",
          runId: a.runId,
          payload: { messageId: a.messageId, role: "bot", blocks: edited.blocks },
        } as never);
        return ev.seq;
      });
      if (seq !== undefined) await notifyRealtime(realtime, run.threadId, seq);
    },
    /**
     * Starts a run of a Stick, with no card and no wait. `asked`: a person asked for it, or pressed a button that starts
     * it, so it opens what they connected. Without it nobody did, and it opens no mail (mailbox-check.ts callerFor).
     */
    /** `routineId`: the run is one of that scheduled task's. It opens what that task may open and may end without a message. */
    startStick: async (lead: Lead, prompt: string, asked = false, routineId?: string, keep?: { sql: string; values: string[] }) => {
      const threadId = await threadOf(prisma, lead.id);
      if (!threadId) return;
      const runId = await prisma.$transaction(async (tx) => {
        const task = await tx.task.create({ data: { spaceId: lead.spaceId, botId: lead.id, threadId, userId: lead.userId, prompt, status: "queued" } });
        const run = await tx.run.create({
          data: { spaceId: lead.spaceId, botId: lead.id, threadId, taskId: task.id, userId: lead.userId, status: "queued", trigger: routineId ? "routine" : "follow_up", routineId },
          select: { id: true },
        });
        if (!asked && !routineId) await tx.$executeRawUnsafe(BY_ITSELF_SQL, run.id);
        if (keep) await tx.$executeRawUnsafe(keep.sql, run.id, ...keep.values);
        return run.id;
      });
      await deps.enqueue(runId);
    },
    /** Words kept as a task that no run has, encrypted as every task is: its id. */
    keepTask: async (lead: Lead, prompt: string): Promise<string> => {
      const threadId = await threadOf(prisma, lead.id);
      if (!threadId) throw new Error("This Stick has no chat.");
      return (await prisma.task.create({ data: { spaceId: lead.spaceId, botId: lead.id, threadId, userId: lead.userId, prompt, status: "completed" } })).id;
    },
    readTask: async (id: string): Promise<string | undefined> => (await prisma.task.findUnique({ where: { id }, select: { prompt: true } }))?.prompt,
    /** The same open card in another Stick's chat (a find belongs to its business's chief, tender-asks.ts). */
    copyAsk: async (a: PostedAsk, to: Lead): Promise<PostedAsk | undefined> => {
      const run = await prisma.run.findUnique({ where: { id: a.runId }, select: { spaceId: true } });
      if (!run) return undefined;
      // Before the message: just after a start the space's keys are not in memory yet.
      await keys(run.spaceId);
      const message = await prisma.message.findUnique({ where: { id: a.messageId } });
      const ask = message && storedMessageBlocks(message as never).find((b) => b.kind === "ask" && b.status !== "answered");
      return ask ? postMessage(to, [ask], true) : undefined;
    },
    /** Takes an unanswered card back: no words of it stay in the chat or on the team list, and its dot goes with it. */
    withdrawAsk: async (a: PostedAsk): Promise<void> => {
      const run = await prisma.run.findUnique({ where: { id: a.runId }, select: { spaceId: true, botId: true, threadId: true } });
      if (!run) return;
      await keys(run.spaceId);
      const message = await prisma.message.findUnique({ where: { id: a.messageId } });
      if (!message) return;
      const seq = await prisma.$transaction(async (tx) => {
        const edited = changeMessageBlocks(message as never, (b) => (b.kind === "ask" ? { kind: "text", text: "", displayOnly: true } : b));
        await tx.run.updateMany({ where: { id: a.runId, status: "waiting_input" }, data: { status: "completed", completedAt: new Date() } });
        if (!edited) return undefined;
        await tx.message.update({ where: { id: a.messageId }, data: { blocks: edited.stored } });
        const ev = await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          type: "thread.message.updated",
          runId: a.runId,
          payload: { messageId: a.messageId, role: "bot", blocks: edited.blocks },
        } as never);
        return ev.seq;
      });
      if (seq !== undefined) await notifyRealtime(realtime, run.threadId, seq);
      await clearDot(run.threadId);
    },
  };
}
