import { describe, expect, it } from "vitest";
import { MAX_FIX_TRIES } from "./harness.js";
import { parseProfileRules, PROFILES, profileFor, threadProfile } from "./model-profile.js";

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
});
