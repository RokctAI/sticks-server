// Where the figures in a Stick's reply may come from, for the number guard (number-guard.ts, agent queue items 810 and
// 982): the person's words, the Stick's instructions, and what its tools answered.
//
// A tool's answer never stands in the message itself: upstream keeps it beside the message (toolHistory), where no app
// reads it. The guard once looked in the messages only, so a figure straight from the calculator was sent back as well.
//
// A helper (run_subagent) works in a chat of its own and brings one text back. That text is no source by itself: each
// of its figures counts only when the helper's own chat shows where it came from. Before, a total that a helper worked
// out in its head went through, because it stood in the Stick's chat.
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { turnTranscriptResults } from "../../../packages/adapters/src/runtime/pi/pi-runtime-transcript.ts";
import { blocksText } from "./keep-going-wiring.js";
import { type PassedOn, uncalculatedNumbers } from "./number-guard.js";

type Block = { kind?: string } & Record<string, unknown>;
type Stored = { id: string; role: string; runId: string | null; blocks: unknown; toolHistory: string | null };
type Kept = { steps?: Array<{ calls?: Array<{ result?: string }> } | null>; transcript?: string };

/** Marks of upstream (tool-step-calls.ts) for a part of an answer that was not kept. */
const NOT_KEPT = /\[(?:result|image) not kept\]|\[\d+ characters not kept\]/;
/** What a helper brought back, as upstream puts it before the Stick (background-helpers.prompt.ts). */
const HELPER_RESULT = /<helper_result [^>]*>([\s\S]*?)<\/helper_result>/;
/** Messages of the Stick's chat, and of a helper's, that are looked through. */
const CHAT_MESSAGES = 30;
const HELPER_MESSAGES = 200;

const listOf = (blocks: unknown): Block[] => (Array.isArray(blocks) ? blocks.filter((b): b is Block => !!b && typeof b === "object") : []);

/** What the tools of one reply answered. `whole` is false when a part of it was not kept: a figure that isn't found then
 *  may well have come from a tool. */
export function toolAnswers(m: Pick<Stored, "blocks" | "toolHistory">): { texts: string[]; whole: boolean } {
  let kept: Kept = {};
  try {
    kept = (m.toolHistory ? JSON.parse(m.toolHistory) : {}) ?? {};
  } catch {
    // Unreadable reads as not kept, below.
  }
  // The turn as the model was sent it, when it was kept: every answer is in it whole.
  const sent = turnTranscriptResults(kept.transcript);
  if (sent) return { texts: sent, whole: true };
  const shown = listOf(m.blocks).reduce((n, b) => n + (b.kind === "steps" && Array.isArray(b.steps) ? b.steps.length : 0), 0);
  const steps = Array.isArray(kept.steps) ? kept.steps.filter((s) => s?.calls?.length) : [];
  const results = steps.flatMap((s) => s!.calls!.map((c) => c.result));
  return {
    texts: results.filter((r): r is string => typeof r === "string"),
    whole: steps.length === shown && results.every((r) => typeof r === "string" && !NOT_KEPT.test(r)),
  };
}

/** What a chat shows besides a Stick's own words: cards, files, forms. Its steps carry its own notes, so they stay out. */
const notItsWords = (blocks: unknown) => JSON.stringify(listOf(blocks).filter((b) => b.kind !== "text" && b.kind !== "steps"));

export type RunFigures = {
  /** The person this run was for. */
  userId: string;
  /** The reply to check. */
  reply: string;
  /** What this run was asked, and the last thing a person wrote: neither may be the check itself. */
  asked: string[];
  sources: string[];
  passedOn: PassedOn[];
};

/** The reply of a run that ended, and what its figures may come from. Undefined when there is nothing to check, or when
 *  a tool's answer was not kept whole, so that nobody can say where a figure came from. */
export async function figuresOf(
  prisma: PrismaClient,
  e: { runId: string; threadId: string },
  instructions: string,
  /** Figures that a chat was told outside its messages (credits-look.ts). */
  told: (threadId: string) => string,
): Promise<RunFigures | undefined> {
  const select = { id: true, role: true, runId: true, blocks: true, toolHistory: true } as const;
  const run = await prisma.run.findUnique({
    where: { id: e.runId },
    select: { userId: true, trigger: true, delegatedFromRunId: true, task: { select: { prompt: true } } },
  });
  if (!run) return undefined;
  const chat = await prisma.message.findMany({ where: { threadId: e.threadId }, orderBy: { seq: "desc" }, take: CHAT_MESSAGES, select: { id: true, role: true, runId: true, blocks: true } });
  // This run's own reply, not a card that the engine wrote under it in the meantime (day-limit.ts): its figures are ours.
  const own = chat.findIndex((m) => m.role === "bot" && m.runId === e.runId);
  const last = chat[Math.max(own, 0)];
  if (!last || last.role !== "bot" || (own < 0 && last.runId)) return undefined;
  const reply = blocksText(last.blocks);
  // Most replies hold no figure that needs a source, and what tools answered can be long: it is read only when it counts.
  if (!uncalculatedNumbers(reply, []).length) return undefined;
  const histories = await prisma.message.findMany({ where: { id: { in: chat.map((m) => m.id) }, role: "bot" }, select: { id: true, toolHistory: true } });
  const historyOf = new Map(histories.map((m) => [m.id, m.toolHistory]));
  const recent: Stored[] = chat.map((m) => ({ ...m, toolHistory: historyOf.get(m.id) ?? null }));
  const said = recent[Math.max(own, 0)]!;

  /** What a helper brought back, with what it had to go by. A helper that isn't there any more is taken at its word. */
  const from = async (where: { id: string } | { sourceMessageId: string }, text: string): Promise<PassedOn> => {
    const helper = await prisma.run.findFirst({ where: { ...where, trigger: "helper" }, select: { id: true, threadId: true, task: { select: { prompt: true } } } });
    if (!helper) return { text, sources: [text] };
    // Its questions, and the answers to them, stand in the Stick's chat under the helper's run.
    const its: Stored[] = await prisma.message.findMany({
      where: { OR: [{ threadId: helper.threadId }, { runId: helper.id }] },
      orderBy: { createdAt: "desc" },
      take: HELPER_MESSAGES,
      select,
    });
    const answers = its.map(toolAnswers);
    if (answers.some((a) => !a.whole)) return { text, sources: [text] };
    return {
      text,
      sources: [
        instructions,
        helper.task?.prompt ?? "",
        told(helper.threadId),
        ...its.map((m) => (m.role === "bot" ? notItsWords(m.blocks) : JSON.stringify(m.blocks))),
        ...answers.flatMap((a) => a.texts),
      ],
    };
  };

  const passedOn: PassedOn[] = [];
  let prompt = run.task?.prompt ?? "";
  const brought = run.trigger === "helper_result" && run.delegatedFromRunId ? HELPER_RESULT.exec(prompt) : null;
  if (brought) {
    passedOn.push(await from({ id: run.delegatedFromRunId! }, brought[1]!));
    prompt = prompt.replace(brought[0], "");
  }

  const sources = [instructions, prompt, told(e.threadId), notItsWords(said.blocks)];
  const before = recent.slice(Math.max(own, 0) + 1);
  for (const m of before) {
    // A helper's card keeps its result for as long as the chat is there.
    const blocks = listOf(m.blocks);
    for (const b of blocks) if (b.kind === "subagent" && typeof b.result === "string") passedOn.push(await from({ sourceMessageId: m.id }, b.result));
    const shown = blocks.map((b) => (b.kind === "subagent" ? { ...b, result: undefined } : b));
    // What this run said on its way to the reply was never looked at, so it vouches for nothing.
    sources.push(m.role === "bot" && m.runId === e.runId ? notItsWords(shown) : JSON.stringify(shown));
  }
  for (const m of [said, ...before]) {
    const answers = toolAnswers(m);
    if (!answers.whole && (m === said || m.runId === e.runId)) return undefined;
    sources.push(...answers.texts);
  }
  const lastUser = recent.find((m) => m.role === "user");
  return { userId: run.userId, reply, asked: [prompt, lastUser ? blocksText(lastUser.blocks) : ""], sources, passedOn };
}
