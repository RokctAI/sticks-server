// One question to a model, outside a chat run, that the business pays (stick-help.ts). It goes to the model gateway as the
// platform's own short questions do (model-chooser.ts gatewayAsk), but through the same credits as a run: `run` is one run of its
// own for Pulsar, so its credits are reserved before the question, a business without credits gets a no, and what was really used
// is settled at the end. It also stands in usage_records, where a Stick's day and the figures count. So nothing is counted twice:
// it is never in sticks_uncharged_calls.
import type { ModelCallObserver } from "../../../packages/adapter-kit/src/index.ts";
import type { AnsweredCall, AutoTier } from "./model-chooser.js";
import { costMicros, priceOf, tokensIn, type Tokens } from "./uncharged-calls.js";

export type Used = { provider: string; model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; totalTokens: number; costUsd: number | null; callId: string };
export type ChargedDeps = {
  run: string;
  /** What it is for, as usage_records names it. */
  kind: string;
  /** Undefined where runs aren't metered. */
  observer: Pick<ModelCallObserver, "beforeCall" | "afterCall"> | undefined;
  send: (tier: AutoTier, prompt: string, maxTokens: number, answered: (call: AnsweredCall) => void) => Promise<string>;
  keep: (used: Used) => Promise<void>;
  price?: (provider: string, id: string) => Tokens | undefined;
};

/** The most a question of this length can cost, in micro-dollars: three characters a token is more than any text has. Pure; tested. */
export function mostMicros(tier: Pick<AutoTier, "provider" | "id">, chars: number, maxTokens: number, price: (provider: string, id: string) => Tokens | undefined = priceOf): number | undefined {
  const p = price(tier.provider, tier.id);
  return p && costMicros({ input: Math.ceil(chars / 3), output: maxTokens, cacheRead: 0, cacheWrite: 0 }, p);
}

/** One question, paid: reserved at the most it can cost, settled at what the answer says it used. */
export function chargedAsk(d: ChargedDeps) {
  let n = 0;
  return async (tier: AutoTier, prompt: string, maxTokens: number): Promise<string> => {
    const callId = `${d.run}:${(n += 1)}`;
    const most = mostMicros(tier, prompt.length, maxTokens, d.price);
    const reservation = await d.observer?.beforeCall({ runId: d.run, callId, operationKind: d.kind, ...(most === undefined ? {} : { maxCostUsd: most / 1_000_000 }) } as never);
    let said: AnsweredCall | undefined;
    let answer: string;
    try {
      answer = await d.send(tier, prompt, maxTokens, (call) => void (said = call));
    } catch (error) {
      // Nobody pays for a question that got no answer; without this its most would stay taken.
      if (reservation) await d.observer?.afterCall(reservation, { costUsd: 0 } as never);
      throw error;
    }
    // An answer that came without its count is counted low, at four characters a token: it is still paid for.
    const used = tokensIn(said?.answer) ?? { input: Math.ceil(prompt.length / 4), output: Math.ceil(answer.length / 4), cacheRead: 0, cacheWrite: 0 };
    const price = (d.price ?? priceOf)(tier.provider, tier.id);
    const kept: Used = {
      provider: tier.provider, model: tier.id, inputTokens: used.input, outputTokens: used.output, cacheReadTokens: used.cacheRead, cacheWriteTokens: used.cacheWrite,
      totalTokens: used.input + used.output + used.cacheRead + used.cacheWrite, costUsd: price ? costMicros(used, price) / 1_000_000 : null, callId,
    };
    if (reservation) {
      const { provider: _p, model: _m, callId: _c, ...usage } = kept;
      await d.observer?.afterCall(reservation, usage as never);
    }
    await d.keep(kept);
    return answer;
  };
}
