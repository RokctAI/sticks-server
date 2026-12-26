// Where the figures in a Stick's reply may come from, for the number guard (number-guard.ts, agent queue items 810, 982
// and 1037): the person's words, the Stick's instructions, and what its tools answered.
//
// A tool's answer never stands in the message itself: upstream keeps it beside the message (toolHistory), where no app
// reads it. The guard once looked in the messages only, so a figure straight from the calculator was sent back as well.
//
// What somebody else worked out is no source by itself. A helper (run_subagent) works in a chat of its own and brings
// one text back; another Stick answers from its own chat (message_bot). Each figure in such a text counts only when the
// run that wrote it had it from somewhere, and so on for whoever told that one. Before, a total that a helper or
// another Stick worked out in its head went through, because it stood in the Stick's chat.
//
// Everything a run told its person is looked at, also what it said on the way (message_user), not its last reply only.
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { isUserProgressClientNonce } from "../../../packages/adapters/src/runs/lifecycle/user-progress.ts";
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
/** What another Stick wrote, as upstream puts it before this one (bot-messages.prompt.ts). */
const STICK_MESSAGE = /<bot_message from=[^>]*>[\s\S]*?<\/bot_message>/;
/** The mark of an answer that went back to another Stick and left no reply in the chat (upstream's quietReplyNonce). */
const QUIET_REPLY = "bot-quiet-reply:";
/** message_bot answers with the Stick's own message, which would vouch for itself. */
const DELIVERED = /"delivered"\s*:\s*"(?:[^"\\]|\\.)*"/g;
/** How long the Stick thinks the work will take, said while it works: a guess that nobody books. */
const WAIT = /\b\d+(?:\s?(?:-|\u2013|to)\s?\d+)?\s?(?:seconds?|secs?|minutes?|mins?)\b/gi;
/** Messages of the Stick's chat, and of a helper's, that are looked through. */
const CHAT_MESSAGES = 30;
const HELPER_MESSAGES = 200;
/** Runs of other Sticks that one check looks into. A figure that came a longer way is taken at its word. */
const OTHER_RUNS = 8;

const listOf = (blocks: unknown): Block[] => (Array.isArray(blocks) ? blocks.filter((b): b is Block => !!b && typeof b === "object") : []);

const notItsMessage = (result: string) => result.replace(DELIVERED, "");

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
  if (sent) return { texts: sent.map(notItsMessage), whole: true };
  const shown = listOf(m.blocks).reduce((n, b) => n + (b.kind === "steps" && Array.isArray(b.steps) ? b.steps.length : 0), 0);
  const steps = Array.isArray(kept.steps) ? kept.steps.filter((s) => s?.calls?.length) : [];
  const results = steps.flatMap((s) => s!.calls!.map((c) => c.result));
  return {
    texts: results.filter((r): r is string => typeof r === "string").map(notItsMessage),
    whole: steps.length === shown && results.every((r) => typeof r === "string" && !NOT_KEPT.test(r)),
  };
}

/** What a chat shows besides a Stick's own words: cards, files, forms. Its steps carry its own notes, so they stay out,
 *  and so does what it wrote to another Stick. */
const OWN_WORDS = new Set(["text", "steps", "bot_message_sent"]);
const notItsWords = (blocks: unknown) => JSON.stringify(listOf(blocks).filter((b) => !OWN_WORDS.has(b.kind ?? "")));

/** A text that somebody else wrote, and how to find what they had to go by. */
type Heard = { text: string; look: () => Promise<PassedOn> };
/** What a run had to go by in its chat. */
type GoneBy = { run: { userId: string; prompt: string; asked: string; trigger: string; sourceMessageId: string | null; delegatedFromRunId: string | null }; said: Array<{ text: string; onTheWay: boolean }>; sources: string[]; heard: Heard[] };

export type RunFigures = {
  /** The person this run was for. */
  userId: string;
  /** The reply to check. */
  reply: string;
  /** What the run told its person before that reply, while it worked. */
  onTheWay: string;
  /** What this run was asked, the last thing a person wrote, and what the run was asked that had somebody else help:
   *  none may be the check itself. */
  asked: string[];
  sources: string[];
  passedOn: PassedOn[];
};

const SELECT = { id: true, role: true, runId: true, blocks: true, toolHistory: true } as const;
const atItsWord = (text: string): PassedOn => ({ text, sources: [text] });

/** What a run that ended told its person, and what its figures may come from. Undefined when there is nothing to check,
 *  or when a tool's answer was not kept whole, so that nobody can say where a figure came from. */
export async function figuresOf(
  prisma: PrismaClient,
  e: { runId: string; threadId: string },
  /** Figures that a chat was told outside its messages (credits-look.ts). */
  told: (threadId: string) => string,
): Promise<RunFigures | undefined> {
  const looked = new Map<string, Promise<GoneBy | undefined>>();
  const heardFrom = new Map<string, PassedOn>();

  /** What a helper brought back, with what it had to go by. A helper that isn't there any more is taken at its word. */
  const fromHelper = async (where: { id: string } | { sourceMessageId: string }, text: string): Promise<PassedOn> => {
    const helper = await prisma.run.findFirst({
      where: { ...where, trigger: "helper" },
      select: { id: true, threadId: true, task: { select: { prompt: true } }, bot: { select: { instructions: true } } },
    });
    if (!helper) return atItsWord(text);
    // Its questions, and the answers to them, stand in the Stick's chat under the helper's run.
    const its: Stored[] = await prisma.message.findMany({
      where: { OR: [{ threadId: helper.threadId }, { runId: helper.id }] },
      orderBy: { createdAt: "desc" },
      take: HELPER_MESSAGES,
      select: SELECT,
    });
    const answers = its.map(toolAnswers);
    if (answers.some((a) => !a.whole)) return atItsWord(text);
    return {
      text,
      sources: [
        helper.bot.instructions ?? "",
        helper.task?.prompt ?? "",
        told(helper.threadId),
        ...its.map((m) => (m.role === "bot" ? notItsWords(m.blocks) : JSON.stringify(m.blocks))),
        ...answers.flatMap((a) => a.texts),
      ],
    };
  };

  /** What another Stick wrote, with what it had to go by in the run that wrote it. It is taken at its word when that
   *  can't be told: the run is still at work, its chat is gone, or it belongs to another business. */
  const fromStick = async (b: Block, spaceId: string): Promise<PassedOn> => {
    const text = String(b.text ?? "");
    const cardId = typeof b.returnToMessageId === "string" ? b.returnToMessageId : undefined;
    const card = cardId ? await prisma.message.findUnique({ where: { id: cardId }, select: { runId: true } }) : null;
    if (!cardId || !card?.runId) return atItsWord(text);
    const before = heardFrom.get(cardId);
    if (before) return before;
    if (!looked.has(card.runId) && looked.size > OTHER_RUNS) return atItsWord(text);
    const run = await prisma.run.findFirst({ where: { id: card.runId, spaceId, status: "completed" }, select: { threadId: true } });
    const by = run && (await goneBy(card.runId, run.threadId));
    if (!by) return atItsWord(text);
    // Two Sticks that each have a figure from the other have it from nowhere.
    heardFrom.set(cardId, { text, sources: by.sources });
    const found = { text, sources: by.sources, passedOn: await passedOnIn(text, by) };
    heardFrom.set(cardId, found);
    return found;
  };

  /** Of what a run heard from others, that which could explain a figure in this text that nothing else does. */
  const passedOnIn = async (text: string, by: GoneBy): Promise<PassedOn[]> => {
    const open = uncalculatedNumbers(text, by.sources).length;
    if (!open) return [];
    const out: PassedOn[] = [];
    for (const h of by.heard) if (uncalculatedNumbers(text, by.sources, [atItsWord(h.text)]).length < open) out.push(await h.look());
    return out;
  };

  const goneBy = (runId: string, threadId: string): Promise<GoneBy | undefined> => {
    const known = looked.get(runId);
    if (known) return known;
    const found = look(runId, threadId);
    looked.set(runId, found);
    return found;
  };

  const look = async (runId: string, threadId: string): Promise<GoneBy | undefined> => {
    const run = await prisma.run.findUnique({
      where: { id: runId },
      select: { userId: true, spaceId: true, trigger: true, delegatedFromRunId: true, sourceMessageId: true, task: { select: { prompt: true } }, bot: { select: { instructions: true } } },
    });
    if (!run) return undefined;
    // The chat up to this run's last message: it may be long ago when another Stick is asked where a figure came from.
    const end = await prisma.message.findFirst({ where: { threadId, runId, role: "bot" }, orderBy: { seq: "desc" }, select: { seq: true } });
    const chat = await prisma.message.findMany({
      where: { threadId, ...(end ? { seq: { lte: end.seq } } : {}) },
      orderBy: { seq: "desc" },
      take: CHAT_MESSAGES,
      select: { ...SELECT, clientNonce: true },
    });
    // This run's own messages, not a card that the engine wrote under them in the meantime (day-limit.ts).
    const mine = (m: (typeof chat)[number]) => m.role === "bot" && (end ? m.runId === runId : m === chat[0] && !m.runId);
    const own = chat.filter(mine);
    if (!own.length) return undefined;
    // What it did stands beside its last reply. Without one (it only wrote on the way) nobody kept what its tools
    // answered. An answer that went straight back to another Stick leaves the card alone when no tool was used.
    const kept = own.some((m) => !isUserProgressClientNonce(m.clientNonce) && (m.clientNonce?.startsWith(QUIET_REPLY) || listOf(m.blocks).some((b) => b.kind === "text" || b.kind === "steps")));
    if (!kept) return undefined;

    const heard: Heard[] = [];
    let prompt = run.task?.prompt ?? "";
    const brought = run.trigger === "helper_result" && run.delegatedFromRunId ? HELPER_RESULT.exec(prompt) : null;
    if (brought) {
      heard.push({ text: brought[1]!, look: () => fromHelper({ id: run.delegatedFromRunId! }, brought[1]!) });
      prompt = prompt.replace(brought[0], "");
    }
    // What another Stick wrote stands in the chat as well, with where it came from.
    if (run.trigger === "bot_message" && chat.some((m) => m.id === run.sourceMessageId)) prompt = prompt.replace(STICK_MESSAGE, "");

    const sources = [run.bot.instructions ?? "", prompt, told(threadId)];
    for (const m of chat) {
      const answers = toolAnswers(m);
      if (!answers.whole && mine(m)) return undefined;
      sources.push(...answers.texts);
      const blocks = listOf(m.blocks);
      // What this run said itself is what is being looked at, so it vouches for nothing.
      const ownWords = mine(m);
      const shown = blocks.flatMap((b): Block[] => {
        // A helper's card keeps its result for as long as the chat is there.
        if (b.kind === "subagent" && typeof b.result === "string") {
          const text = b.result;
          heard.push({ text, look: () => fromHelper({ sourceMessageId: m.id }, text) });
          return [{ ...b, result: undefined }];
        }
        if (b.kind === "bot_message_received") {
          heard.push({ text: String(b.text ?? ""), look: () => fromStick(b, run.spaceId) });
          return [];
        }
        return b.kind === "bot_message_sent" ? [] : [b];
      });
      sources.push(ownWords ? notItsWords(shown) : JSON.stringify(shown));
    }
    const lastUser = chat.find((m) => m.role === "user");
    const texts = own.map((m) => ({ text: blocksText(m.blocks), onTheWay: isUserProgressClientNonce(m.clientNonce) })).filter((m) => m.text);
    return { run: { ...run, prompt, asked: lastUser ? blocksText(lastUser.blocks) : "" }, said: texts, sources, heard };
  };

  // Most messages hold no figure that needs a source, and what tools answered can be long: it is read only when it counts.
  const first = await prisma.message.findMany({ where: { threadId: e.threadId, runId: e.runId, role: "bot" }, select: { blocks: true } });
  if (first.length && !uncalculatedNumbers(first.map((m) => blocksText(m.blocks)).join("\n"), []).length) return undefined;
  const by = await goneBy(e.runId, e.threadId);
  if (!by) return undefined;
  // A check that asked another Stick or a helper gets their answer in a run of its own. That one isn't checked again, or
  // two Sticks could go on for ever.
  const { trigger, sourceMessageId, delegatedFromRunId } = by.run;
  const cardId =
    trigger === "bot_message" && sourceMessageId
      ? (await prisma.message.findUnique({ where: { id: sourceMessageId }, select: { replyToMessageId: true } }))?.replyToMessageId
      : trigger === "helper_result" && delegatedFromRunId
        ? (await prisma.run.findUnique({ where: { id: delegatedFromRunId }, select: { sourceMessageId: true } }))?.sourceMessageId
        : undefined;
  const cardRun = cardId ? (await prisma.message.findUnique({ where: { id: cardId }, select: { runId: true } }))?.runId : undefined;
  const helpWanted = cardRun ? (await prisma.run.findUnique({ where: { id: cardRun }, select: { task: { select: { prompt: true } } } }))?.task?.prompt : undefined;
  // The newest first: the reply, and before it what was said on the way.
  const reply = by.said.filter((m) => !m.onTheWay).map((m) => m.text)[0] ?? "";
  const onTheWay = by.said.filter((m) => m.text !== reply).map((m) => m.text.replace(WAIT, " ")).join("\n");
  return {
    userId: by.run.userId,
    reply,
    onTheWay,
    asked: [by.run.prompt, by.run.asked, helpWanted ?? ""],
    sources: by.sources,
    passedOn: await passedOnIn(`${reply}\n${onTheWay}`, by),
  };
}
