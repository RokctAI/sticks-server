import { describe, expect, it } from "vitest";
import { autoModelChooser, gatewayAsk, parseAutoTiers, type AnsweredCall } from "./model-chooser.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { costMicros, countUncharged, priceOf, recordUncharged, summaryModel, tokensIn } from "./uncharged-calls.js";

// AI work that no credit is taken for (agent queue item 753). The count itself on a real Postgres: uncharged-calls-db.test.ts.
const tier = { provider: "anthropic", id: "claude-haiku-5-5", family: "haiku" };
const PRICE = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };

describe("what an answer from the gateway used", () => {
  it("reads Anthropic's way and OpenAI's, whose prompt holds what came from its cache", () => {
    expect(tokensIn({ usage: { input_tokens: 300, output_tokens: 4, cache_read_input_tokens: 50, cache_creation_input_tokens: 20 } })).toEqual({ input: 300, output: 4, cacheRead: 50, cacheWrite: 20 });
    expect(tokensIn({ usage: { prompt_tokens: 300, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 100 } } })).toEqual({ input: 200, output: 4, cacheRead: 100, cacheWrite: 0 });
  });

  it("an answer that says nothing about it, or something odd, never breaks the question", () => {
    for (const odd of [undefined, null, "text", {}, { usage: null }, { usage: "x" }]) expect(tokensIn(odd)).toBeUndefined();
    expect(tokensIn({ usage: { input_tokens: -3, output_tokens: "many" } })).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("is priced for a million tokens, and never rounded down to nothing", () => {
    expect(costMicros({ input: 300, output: 4, cacheRead: 0, cacheWrite: 0 }, PRICE)).toBe(320);
    expect(costMicros({ input: 0, output: 0, cacheRead: 1, cacheWrite: 0 }, PRICE)).toBe(1);
  });

  it("the models of the Auto list that runs live have a price, and an unknown one has none", () => {
    for (const t of parseAutoTiers("anthropic/claude-haiku-5-5,anthropic/claude-sonnet-5-5,anthropic/claude-opus-5-5")) {
      const price = priceOf(t.provider, t.id);
      expect(price?.input, t.id).toBeGreaterThan(0);
      expect(price?.output, t.id).toBeGreaterThan(0);
    }
    expect(priceOf("anthropic", "no-such-model")).toBeUndefined();
    expect(priceOf("nobody", "x")).toBeUndefined();
  });
});

describe("each question says whose it was", () => {
  const answers = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const ask = (seen: AnsweredCall[], fetchFn: typeof fetch) =>
    gatewayAsk({ baseFor: (p) => `https://gw/${p}`, headersFor: () => ({}), fetchFn, answered: (c) => seen.push(c) });

  it("with the model and the chat, through both kinds of provider", async () => {
    const seen: AnsweredCall[] = [];
    const anthropic = { content: [{ type: "text", text: "opus" }], usage: { input_tokens: 9, output_tokens: 1 } };
    const openai = { choices: [{ message: { content: "opus" } }], usage: { prompt_tokens: 9, completion_tokens: 1 } };
    expect(await ask(seen, answers(anthropic))(tier, "q", "t1")).toBe("opus");
    expect(await ask(seen, answers(openai))({ ...tier, provider: "groq" }, "q")).toBe("opus");
    expect(seen).toEqual([{ tier, about: "t1", answer: anthropic }, { tier: { ...tier, provider: "groq" }, about: undefined, answer: openai }]);
  });

  it("a question the gateway refused is not counted", async () => {
    const seen: AnsweredCall[] = [];
    await expect(ask(seen, answers({}, 503))(tier, "q", "t1")).rejects.toThrow("503");
    expect(seen).toEqual([]);
  });

  it("Auto asks about the chat it chooses for", async () => {
    const about: unknown[] = [];
    const choose = autoModelChooser({ tiers: parseAutoTiers("a/x-lite,a/x-max"), work: async ({ threadId }) => ({ key: threadId, text: "Write the bid" }), ask: async (_t, _p, chat) => (about.push(chat), "lite") });
    await choose({ runId: "r1", threadId: "t1", provider: "a", id: "x-lite" });
    expect(about).toEqual(["t1"]);
  });
});

describe("writing it down", () => {
  const usage = { usage: { input_tokens: 1_000, output_tokens: 10 } };

  it("keeps the kind, the model, the tokens and the cost, and nothing that was said", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const query = (async (sql: string, values: unknown[] = []) => (calls.push({ sql, values }), [])) as unknown as SqlQuery;
    await recordUncharged(query, "second_look", { tier, about: "t1", answer: { ...usage, content: [{ type: "text", text: "NO, wrong person" }] } }, new Date("2026-12-27T04:10:00Z"));
    const [, insert] = calls;
    expect(insert!.values.slice(0, 5)).toEqual(["t1", "second_look", "anthropic/claude-haiku-5-5", new Date("2026-12-27T04:10:00Z"), 1_010]);
    expect(insert!.values[5]).toBeGreaterThan(0);
    expect(JSON.stringify(calls)).not.toContain("wrong person");
    await recordUncharged(query, "second_look", { tier, answer: {} });
    expect(calls).toHaveLength(2);
  });

  it("a database that is away never reaches the Stick that asked", async () => {
    const query = (async () => Promise.reject(new Error("no database"))) as unknown as SqlQuery;
    expect(() => countUncharged(query, "names")({ tier, answer: usage })).not.toThrow();
    await new Promise((done) => setTimeout(done, 0));
  });
});

describe("the model a chat's summary runs on", () => {
  const strong = { provider: "anthropic", id: "claude-opus-5-5", apiKey: "gateway-key-for-tests", contextWindow: 9, maxTokens: 8, thinkingLevel: "high", reasoning: true };

  it("is the cheapest one, by the same way to the gateway and without what belonged to the other", () => {
    expect(summaryModel(tier, strong)).toEqual({ provider: "anthropic", id: "claude-haiku-5-5", apiKey: "gateway-key-for-tests" });
    expect(strong.id).toBe("claude-opus-5-5");
  });

  it("stays what it was for a model somebody connected, another provider, the cheapest itself, and without an Auto list", () => {
    for (const model of [{ ...strong, connectionId: "c1" }, { ...strong, oauth: {} }, { ...strong, provider: "openai" }, { ...strong, id: tier.id }]) expect(summaryModel(tier, model)).toBe(model);
    expect(summaryModel(undefined, strong)).toBe(strong);
  });
});
