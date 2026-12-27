// How often a Stick may change an answer that was sent (Ray 2026-12-27: "Sticks keep reaching for correction tool", then
// "Don't take it out just make them know they don't get rewarded by using correct tool do they must get things correct
// first time" and "Maybe limit number of times they have access to it per day").
//
//   - CORRECTIONS_A_DAY for each Stick, on its business's own day. After that correct_last_reply isn't offered to it until
//     midnight, neither in its list nor by find_tool, so there is no refused step to show. A mistake that it still finds is
//     said in one short line of its next reply (templates/stick-defaults.md, number-guard.ts).
//   - A person who points out a mistake is always helped: the tool is there, and that correction counts for nothing here.
//     Nobody can tell that for sure from words in every language, so in doubt it was one (pointsOutMistake).
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { clockOf, dayIn } from "./day-limit.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export const CORRECTIONS_A_DAY = 3;
export const CORRECT_TOOL = "correct_last_reply";

const words = (list: string) => new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${list})(?![\p{L}\p{N}])`, "iu");
/** Words that point out a mistake, or ask about one. */
const MISTAKE = words(
  String.raw`wrong\w*|incorrect\w*|mistak\w*|errors?|inaccurate|false|untrue|typos?|outdated|correct\w*|fix\w*|no|nope|not|never|\w+n['’]t|(?:do|does|did|is|are|was|ca|wo)nt|actually|instead|meant|should|supposed|again|sure|really|check|missing|missed|forgot\w*|left out|twice|double|changed?|removed?|different|you said|you told|` +
  String.raw`verkeerd\w*|foute?|foutief|nie|nee|nooit|reg|korrigeer|eintlik|seker|weer|vergeet|moet|moes|kyk|jy het gesê`,
);
/** Small words that only stand in English or Afrikaans, so that the list above can be trusted. */
const KNOWN = new RegExp(words("the|is|are|you|my|we|please|what|how|when|can|could|send|make|show|give|and|for|this|to|thanks?|die|ek|jy|jou|ons|asseblief|wat|hoe|kan|stuur|maak|wys|en|vir|hierdie|dankie").source, "giu");
/** Said back without a word about the answer. */
const FINE = /^\W*(?:ok(?:ay|ey|e)?|kk?|thanks?|thank you|thx|great|good|nice|perfect|cool|yes|yep|yeah|sure|done|hi|hello|hey|good (?:morning|afternoon|evening|night)|dankie|goed|ja|reg so|mooi|lekker|hallo|môre|siyabonga|ngiyabonga|yebo|enkosi|ke a leboha)\b[\s\p{P}\p{S}]*$/iu;
/** Upstream puts the Stick's memory under the message (run-instructions.prompt.ts). */
const TURN_DATA = "\n\nCurrent turn data from Sticks (JSON):";

/** Whether a person's message may point out a mistake. False only when it plainly doesn't. Pure; tested. */
export function pointsOutMistake(message: string): boolean {
  const said = message.split(TURN_DATA)[0]!.trim();
  // A picture or a voice note without words: nobody can tell.
  if (!said) return true;
  if (FINE.test(said)) return false;
  if (MISTAKE.test(said)) return true;
  const count = said.split(/\s+/).length;
  // "R61,222?" or "Friday" may well be the right answer; a longer message in a language we don't read may be anything.
  return count <= 3 || (said.match(KNOWN)?.length ?? 0) < Math.max(2, count / 8);
}

export type LimitDeps = { query: SqlQuery; prisma: PrismaClient; asSystem: <T>(fn: () => Promise<T>) => Promise<T> };

/** Started by a person who is there: their words, a reaction or a chat app. A follow-up counts when they wrote it. */
const PERSON = new Set(["user", "reaction", "messaging"]);

/** Whether this run answers a person who may be pointing out a mistake. */
export async function askedToCorrect(d: LimitDeps, runId: string): Promise<boolean> {
  if (!runId) return false;
  const run = await d.asSystem(() =>
    d.prisma.run.findUnique({ where: { id: runId }, select: { trigger: true, task: { select: { prompt: true } }, sourceMessage: { select: { role: true } } } }),
  );
  if (!run || !(PERSON.has(run.trigger) || (run.trigger === "follow_up" && run.sourceMessage?.role === "user"))) return false;
  return run.trigger === "reaction" || pointsOutMistake(run.task?.prompt ?? "");
}

/** The answers this Stick changed today by itself, or because the look after its reply asked it to. */
export async function correctionsToday(query: SqlQuery, botId: string, now: Date = new Date()): Promise<number> {
  const { start } = dayIn(await clockOf(query, botId), now);
  const [r] = (await query(
    `SELECT count(*)::int AS n FROM sticks_message_edits m WHERE m.bot_id = $1 AND m.edited_at >= $2
       AND NOT EXISTS (SELECT 1 FROM sticks_harness_events h WHERE h.kind = 'own_correction' AND h.stick = m.bot_id AND h.thread = m.thread_id
             AND h.at >= $2 AND h.detail->>'message' = m.message_id AND h.detail->>'asked' = 'true')`,
    [botId, start],
  )) as Array<{ n: number }>;
  return r?.n ?? 0;
}

/** Whether correct_last_reply is left out of what this run is offered. */
export async function noMoreCorrections(d: LimitDeps, botId: string, runId: string, now: Date = new Date()): Promise<boolean> {
  return (await correctionsToday(d.query, botId, now)) >= CORRECTIONS_A_DAY && !(await askedToCorrect(d, runId));
}
