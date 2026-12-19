import { describe, expect, it } from "vitest";
import { MAX_FIX_TRIES } from "./harness.js";
import { sticksRunLimits, applySticksRunLimits } from "../../../packages/adapters/src/runs/turn/sticks-run-limits.ts";
import { MIN_PROMPT_TOKENS, MIN_TURN_TOOL_CALLS, parseProfileLimits, parseProfileRules, PROFILES, profileFor, runLimitsFor, threadProfile } from "./model-profile.js";

describe("per-model profile", () => {
  it("small models keep today's rails; big models get looser ones", () => {
    expect(PROFILES.small).toEqual({ name: "small", fixTries: MAX_FIX_TRIES, hardStepThinking: "high", secondLook: ["money", "irreversible"] });
    expect(PROFILES.large.fixTries).toBeGreaterThan(PROFILES.small.fixTries);
    expect(PROFILES.large.hardStepThinking).toBe("off");
    expect(PROFILES.large.secondLook).toEqual(["money"]);
  });

  it("picks by the model id, small words first", () => {
    expect(profileFor("claude-haiku-5-5").name).toBe("small");
    expect(profileFor("claude-sonnet-5-5").name).toBe("large");
    expect(profileFor("claude-opus-5-5").name).toBe("large");
    expect(profileFor("gpt-5").name).toBe("large");
    expect(profileFor("gpt-5-mini").name).toBe("small");
    expect(profileFor("gemini-3-flash").name).toBe("small");
  });

  it("an unknown model or no model gets the small profile", () => {
    expect(profileFor("llama-4-scout").name).toBe("small");
    expect(profileFor("").name).toBe("small");
    expect(profileFor(undefined).name).toBe("small");
    expect(profileFor(null).name).toBe("small");
  });

  it("STICKS_MODEL_PROFILES comes before the built-in rules and skips bad entries", () => {
    const { rules, skipped } = parseProfileRules(" Sonnet=small, scout=large, oops, x=huge ,=large");
    expect(skipped).toEqual(["oops", "x=huge", "=large"]);
    expect(profileFor("claude-sonnet-5-5", rules).name).toBe("small");
    expect(profileFor("llama-4-scout", rules).name).toBe("large");
    expect(profileFor("claude-opus-5-5", rules).name).toBe("large");
    expect(parseProfileRules(undefined).skipped).toEqual([]);
  });

  it("looks a chat up by its newest run's model; a failed lookup is small", async () => {
    const models: Record<string, string> = { t1: "claude-opus-5-5", t2: "claude-haiku-5-5" };
    const of = threadProfile(async (t) => models[t]);
    expect((await of("t1")).name).toBe("large");
    expect((await of("t2")).name).toBe("small");
    expect((await of("t3")).name).toBe("small");
    expect((await of("")).name).toBe("small");
    const broken = threadProfile(async () => {
      throw new Error("db down");
    });
    expect((await broken("t1")).name).toBe("small");
  });

  it("step size and prompt length are unset by default, so every run keeps today's limits", () => {
    for (const profile of [PROFILES.small, PROFILES.large]) {
      expect(profile.turnToolCalls).toBeUndefined();
      expect(profile.promptTokens).toBeUndefined();
      expect(runLimitsFor(profile)).toEqual({});
    }
    expect(parseProfileLimits(undefined)).toEqual({ profiles: PROFILES, skipped: [] });
    expect(parseProfileLimits("").profiles).toEqual(PROFILES);
  });

  it("STICKS_MODEL_PROFILE_LIMITS sets step size and prompt length per profile and skips bad entries", () => {
    const { profiles, skipped } = parseProfileLimits(
      " small.steps=40, Small.Prompt=64000 ,large.steps=120, large.steps=2, small.prompt=900, huge.steps=50, small.steps=forty, steps=40",
    );
    expect(skipped).toEqual(["large.steps=2", "small.prompt=900", "huge.steps=50", "small.steps=forty", "steps=40"]);
    expect(profiles.small).toMatchObject({ turnToolCalls: 40, promptTokens: 64000, fixTries: PROFILES.small.fixTries });
    expect(profiles.large.turnToolCalls).toBe(120);
    expect(profiles.large.promptTokens).toBeUndefined();
    // The built-in profiles are never changed by a setting.
    expect(PROFILES.small.turnToolCalls).toBeUndefined();
    expect(MIN_TURN_TOOL_CALLS).toBeGreaterThan(1);
    expect(MIN_PROMPT_TOKENS).toBeGreaterThan(1000);
    const rules = parseProfileRules(undefined).rules;
    expect(runLimitsFor(profileFor("claude-haiku-5-5", rules, profiles))).toEqual({ wrapUpAfterToolCalls: 40, contextBudgetTokens: 64000 });
    expect(runLimitsFor(profileFor("claude-opus-5-5", rules, profiles))).toEqual({ wrapUpAfterToolCalls: 120 });
    expect(runLimitsFor(profileFor(undefined, rules, profiles))).toEqual({ wrapUpAfterToolCalls: 40, contextBudgetTokens: 64000 });
  });
});

describe("run limits on the run request (patch 0079)", () => {
  type Request = Parameters<typeof applySticksRunLimits>[0];
  const request = (extra: Partial<Request> = {}) =>
    ({ runId: "r1", botId: "b1", threadId: "t1", model: { provider: "anthropic", id: "claude-haiku-5-5" }, ...extra }) as Request;
  const withHooks = (hooks: typeof sticksRunLimits, fn: () => void) => {
    sticksRunLimits.push(...hooks);
    try {
      fn();
    } finally {
      sticksRunLimits.splice(0, sticksRunLimits.length);
    }
  };

  it("leaves a run as it is with no hook, or a hook that sets nothing", () => {
    const r = request();
    applySticksRunLimits(r);
    expect(r.wrapUpAfterToolCalls).toBeUndefined();
    expect(r.contextBudgetTokens).toBeUndefined();
    withHooks([() => runLimitsFor(PROFILES.small), () => undefined], () => applySticksRunLimits(r));
    expect("wrapUpAfterToolCalls" in r).toBe(false);
    expect("contextBudgetTokens" in r).toBe(false);
  });

  it("sets the profile's limits from the run's model", () => {
    const { profiles } = parseProfileLimits("small.steps=40,small.prompt=64000,large.steps=120");
    const rules = parseProfileRules(undefined).rules;
    const hook: (typeof sticksRunLimits)[number] = (run) => runLimitsFor(profileFor(run.model.id, rules, profiles));
    const small = request();
    const large = request({ model: { provider: "anthropic", id: "claude-opus-5-5" } as Request["model"] });
    withHooks([hook], () => {
      applySticksRunLimits(small);
      applySticksRunLimits(large);
    });
    expect(small).toMatchObject({ wrapUpAfterToolCalls: 40, contextBudgetTokens: 64000 });
    expect(large.wrapUpAfterToolCalls).toBe(120);
    expect(large.contextBudgetTokens).toBeUndefined();
  });

  it("only tightens: a helper run keeps its own lower limits", () => {
    const helper = request({ wrapUpAfterToolCalls: 60, contextBudgetTokens: 128_000 });
    withHooks([() => ({ wrapUpAfterToolCalls: 120, contextBudgetTokens: 64_000 })], () => applySticksRunLimits(helper));
    expect(helper).toMatchObject({ wrapUpAfterToolCalls: 60, contextBudgetTokens: 64_000 });
  });

  it("a hook that fails or answers nonsense leaves the run as it is", () => {
    const r = request({ wrapUpAfterToolCalls: 60 });
    withHooks(
      [
        () => {
          throw new Error("profile lookup broke");
        },
        () => ({ wrapUpAfterToolCalls: 0, contextBudgetTokens: -5 }),
        () => ({ wrapUpAfterToolCalls: 1.5, contextBudgetTokens: Number.NaN }),
      ],
      () => applySticksRunLimits(r),
    );
    expect(r.wrapUpAfterToolCalls).toBe(60);
    expect(r.contextBudgetTokens).toBeUndefined();
  });
});
