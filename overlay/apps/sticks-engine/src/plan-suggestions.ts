// Suggested answers for "Set up this business" (Ray 2027-01-02: "a stick could know about the business and suggest answers to
// others until user confirm them", and "few info can make it recommend fill for the rest or as they get confirmed").
//
// The app asks on the owner's press, and again after some answers were confirmed. It sends the questions that are still open
// and what the owner confirmed (agent pulsar cmds_ported.py ready_plan_answers, which decides what may be suggested and what
// may be told). Here the owner's own messages to the Sticks of this one business come beside that, and one short call of the
// cheapest model of Auto proposes the rest. The app keeps the proposals in Pulsar, marked as suggested, where they count
// nowhere until the owner confirms one. Nothing is stored here.
//
// Never from another business, also not of the same owner: only messages in this organization's spaces, written by the person
// who asks. Never what somebody else wrote, or a Stick.
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import type { AutoTier } from "./model-chooser.js";
import { blocksText } from "./keep-going-wiring.js";
import { knowsSomething, line, readAsk, readSuggestions, type Suggestion, suggestionPrompt, withoutNumbers } from "./plan-suggestion-words.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { UNCHARGED_CALLS_TABLE_SQL } from "./uncharged-calls.js";

/** The platform pays for these, so a business has so many in a day. */
export const SUGGESTIONS_A_DAY = 12;
export const SUGGESTION_TOKENS = 1600;
/** Of what the owner wrote: how the first chats described the business, and what is newest. */
const FIRST_CHARS = 2000;
const NEWEST_CHARS = 4000;

/** What the owner wrote to the Sticks of one business: the 60 oldest messages, or the 60 newest with the newest first. */
export type WordsReader = (who: { org: string; user: string }, order: "asc" | "desc") => Promise<Array<{ id: string; blocks: unknown }>>;

export function prismaWords(prisma: PrismaClient, asSystem: <T>(fn: () => Promise<T>) => Promise<T>): WordsReader {
  return ({ org, user }, order) =>
    asSystem(() =>
      prisma.message.findMany({
        where: { role: "user", authorUserId: user, thread: { space: { organizationId: org } } },
        orderBy: { createdAt: order },
        take: 60,
        select: { id: true, blocks: true },
      }),
    );
}

/** The owner's own messages, oldest first: the first ones and the newest. */
export async function ownersWords(read: WordsReader, who: { org: string; user: string }): Promise<string[]> {
  const take = async (order: "asc" | "desc", chars: number) => {
    const out: Array<{ id: string; text: string }> = [];
    let left = chars;
    for (const m of await read(who, order)) {
      const text = withoutNumbers(line(blocksText(m.blocks), 1000));
      if (!text) continue;
      if ((left -= text.length) < 0) break;
      out.push({ id: m.id, text });
    }
    return out;
  };
  const first = await take("asc", FIRST_CHARS);
  const seen = new Set(first.map((m) => m.id));
  const newest = (await take("desc", NEWEST_CHARS)).filter((m) => !seen.has(m.id)).reverse();
  return [...first, ...newest].map((m) => m.text);
}

export type SuggestionDeps = {
  query: SqlQuery;
  words: WordsReader;
  tier: AutoTier;
  /** gatewayAsk, counted as "plan_suggestions" for the organization named. */
  ask: (tier: AutoTier, prompt: string, org: string) => Promise<string>;
};

export class TooManySuggestions extends Error {}

const busy = new Set<string>();

/** One round for one business. Throws TooManySuggestions when the day's are used up or one is under way. */
export async function suggestPlanAnswers(deps: SuggestionDeps, who: { org: string; user: string }, body: unknown): Promise<Record<string, Suggestion>> {
  const { open, known } = readAsk(body);
  if (!open.length) return {};
  if (busy.has(who.org)) throw new TooManySuggestions();
  busy.add(who.org);
  try {
    await ensureTable(deps.query, UNCHARGED_CALLS_TABLE_SQL);
    const used = (await deps.query(
      `SELECT COALESCE(SUM(calls), 0)::int AS n FROM sticks_uncharged_calls WHERE org_id = $1 AND kind = 'plan_suggestions' AND hour > now() - interval '24 hours'`,
      [who.org],
    )) as Array<{ n: number }>;
    if ((used[0]?.n ?? 0) >= SUGGESTIONS_A_DAY) throw new TooManySuggestions();
    const words = await ownersWords(deps.words, who);
    if (!knowsSomething(known, words)) return {};
    return readSuggestions(await deps.ask(deps.tier, suggestionPrompt(open, known, words), who.org), open, known, words);
  } finally {
    busy.delete(who.org);
  }
}
