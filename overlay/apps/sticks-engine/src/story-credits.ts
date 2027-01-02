// What a story costs is paid by the business (stories.ts). Its asks go to the model gateway beside a chat run, as the platform's
// own short questions do (model-chooser.ts gatewayAsk), but through the same credits as a run: a story is one run of its own
// for Pulsar ("story-<id>"), so its credits are reserved before the first ask, a business without credits gets a no, and what
// was really used is settled at the end. Each ask also stands in usage_records, where a Stick's day and the figures count.
import type { ModelCallObserver } from "../../../packages/adapter-kit/src/index.ts";
import type { AnsweredCall, AutoTier } from "./model-chooser.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { costMicros, priceOf, tokensIn, type Tokens } from "./uncharged-calls.js";

const PREFIX = "story-";
export const storyRun = (id: string): string => `${PREFIX}${id}`;
export const isStoryRun = (run: string): boolean => run.startsWith(PREFIX);
/** The Stick that a story's run belongs to. */
export async function storyOfRun(query: SqlQuery, run: string): Promise<string | undefined> {
  const [row] = (await query(`SELECT bot_id FROM sticks_stories WHERE id = $1`, [run.slice(PREFIX.length)])) as Array<{ bot_id: string }>;
  return row?.bot_id;
}

export type Used = { provider: string; model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; totalTokens: number; costUsd: number | null; callId: string };
export type ChargedDeps = {
  run: string;
  /** Undefined where runs aren't metered. */
  observer: Pick<ModelCallObserver, "beforeCall" | "afterCall"> | undefined;
  send: (tier: AutoTier, prompt: string, maxTokens: number, answered: (call: AnsweredCall) => void) => Promise<string>;
  keep: (used: Used) => Promise<void>;
  price?: (provider: string, id: string) => Tokens | undefined;
};

/** One ask, paid: reserved at the most it can cost, settled at what the answer says it used. */
export function chargedAsk(d: ChargedDeps) {
  let n = 0;
  return async (tier: AutoTier, prompt: string, maxTokens: number): Promise<string> => {
    const callId = `${d.run}:${(n += 1)}`;
    const price = (d.price ?? priceOf)(tier.provider, tier.id);
    // Three characters a token is more than any text has.
    const most = price ? costMicros({ input: Math.ceil(prompt.length / 3), output: maxTokens, cacheRead: 0, cacheWrite: 0 }, price) / 1_000_000 : undefined;
    const reservation = await d.observer?.beforeCall({ runId: d.run, callId, operationKind: "story", ...(most === undefined ? {} : { maxCostUsd: most }) } as never);
    let said: AnsweredCall | undefined;
    const answer = await d.send(tier, prompt, maxTokens, (call) => void (said = call));
    const used = tokensIn(said?.answer);
    const costUsd = used && price ? costMicros(used, price) / 1_000_000 : null;
    const kept: Used = {
      provider: tier.provider, model: tier.id, inputTokens: used?.input ?? 0, outputTokens: used?.output ?? 0, cacheReadTokens: used?.cacheRead ?? 0, cacheWriteTokens: used?.cacheWrite ?? 0,
      totalTokens: used ? used.input + used.output + used.cacheRead + used.cacheWrite : 0, costUsd, callId,
    };
    if (reservation && used) await d.observer?.afterCall(reservation, { inputTokens: kept.inputTokens, outputTokens: kept.outputTokens, cacheReadTokens: kept.cacheReadTokens, cacheWriteTokens: kept.cacheWriteTokens, totalTokens: kept.totalTokens, costUsd } as never);
    await d.keep(kept);
    return answer;
  };
}
