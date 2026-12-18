// The chat side of stuck-cards.ts: the "I'm stuck" card is written straight into the chat where the step ran, as the
// Stick, with no model turn. Like a tender card (tender-ask-store.ts), it is a waiting run holding one ask, so apps
// show it with its buttons; sticks_stuck_cards marks the run as a stuck card and the ask-answer hook (patch 0053)
// takes the answer (closing it is the tender store's closeAsk). Unlike a tender card, it goes in the chat of the run
// that got stuck, for the person who asked.
import type { RealtimeFanout } from "../../../packages/adapter-kit/src/index.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { contentEncryptionOf } from "../../../packages/db/src/encryption/content-encryption.ts";
import { notifyRealtime } from "../../../packages/db/src/threads/event-stream.ts";
import { appendEventInTransaction } from "../../../packages/db/src/threads/events.ts";
import { createThreadMessageInTransaction } from "../../../packages/db/src/threads/messages.ts";
import { TENDER_FIND_TRIGGER } from "./tender-ask-store.js";
import { STUCK_TASK, type StuckBlock, type StuckChat } from "./stuck-cards.js";

type Deps = { prisma: PrismaClient; realtime: RealtimeFanout; enqueue: (runId: string) => Promise<void> };

export function stuckCardStore(deps: Deps) {
  const { prisma, realtime } = deps;
  const keys = (spaceId: string) => contentEncryptionOf(prisma)?.ring.all(spaceId);

  return {
    /** The chat, if it is this Stick's: whose it is comes from the newest run of this Stick in it (the one that got stuck). */
    chat: async (stick: string, threadId: string): Promise<StuckChat | undefined> => {
      const run = await prisma.run.findFirst({ where: { threadId, botId: stick }, orderBy: { createdAt: "desc" }, select: { spaceId: true, userId: true } });
      return run ? { threadId, botId: stick, spaceId: run.spaceId, userId: run.userId } : undefined;
    },
    postAsk: async (chat: StuckChat, block: StuckBlock): Promise<{ runId: string; messageId: string } | undefined> => {
      await keys(chat.spaceId);
      const blocks = [block];
      const done = await prisma.$transaction(async (tx) => {
        const task = await tx.task.create({
          data: { spaceId: chat.spaceId, botId: chat.botId, threadId: chat.threadId, userId: chat.userId, prompt: STUCK_TASK, status: "waiting_input" },
        });
        // A card's run is never a person's turn; "routine" is the closed enum's unattended value (tender-ask-store.ts).
        const run = await tx.run.create({
          data: { spaceId: chat.spaceId, botId: chat.botId, threadId: chat.threadId, taskId: task.id, userId: chat.userId, status: "waiting_input", trigger: TENDER_FIND_TRIGGER },
          select: { id: true },
        });
        const message = await createThreadMessageInTransaction(tx, { threadId: chat.threadId, role: "bot", blocks: blocks as never, botId: chat.botId, runId: run.id });
        const ev = await appendEventInTransaction(tx, {
          spaceId: chat.spaceId,
          threadId: chat.threadId,
          botId: chat.botId,
          type: "thread.message.created",
          runId: run.id,
          payload: { messageId: message.id, role: "bot", blocks },
        } as never);
        return { runId: run.id, messageId: message.id, seq: ev.seq };
      });
      await notifyRealtime(realtime, chat.threadId, done.seq);
      return { runId: done.runId, messageId: done.messageId };
    },
    startStick: async (chat: StuckChat, prompt: string): Promise<void> => {
      const runId = await prisma.$transaction(async (tx) => {
        const task = await tx.task.create({ data: { spaceId: chat.spaceId, botId: chat.botId, threadId: chat.threadId, userId: chat.userId, prompt, status: "queued" } });
        const run = await tx.run.create({
          data: { spaceId: chat.spaceId, botId: chat.botId, threadId: chat.threadId, taskId: task.id, userId: chat.userId, status: "queued", trigger: "follow_up" },
          select: { id: true },
        });
        return run.id;
      });
      await deps.enqueue(runId);
    },
  };
}
