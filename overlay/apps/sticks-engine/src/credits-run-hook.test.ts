import { describe, expect, it } from "vitest";
import { normalizeRunError } from "../../../packages/core/src/runs/run-error.ts";
import { isTerminalModelSetupError } from "../../../packages/adapters/src/runs/turn/run-model.ts";
import { creditsRunHook } from "./credits-run-hook.js";
import { CreditsRefused, type CreditsTransport } from "./pulsar-credits.js";

const refusing: CreditsTransport = { call: async () => ({ ok: false, reason: "tenant_credits_exhausted" }) };
const query = async () => [] as unknown[];

describe("the apps' view of a stored run error", () => {
  it("shows each credits text as the summary with nothing registered at runtime (web and mobile call normalizeRunError)", () => {
    for (const reason of ["tenant_credits_exhausted", "stick_daily_cap", "service_unavailable"]) {
      const text = new CreditsRefused(reason).message;
      expect(normalizeRunError(text).summary).toBe(text);
    }
  });
});

describe("a chat run refused credits", () => {
  it("shows the person the friendly text as the run's summary, and is final", async () => {
    const hook = creditsRunHook(refusing, query, async () => "bot1");
    const observer = hook.observer({ userId: "u1", spaceId: "s1" });
    let thrown: unknown;
    try {
      await observer.beforeCall({ runId: "r1", provider: "p", modelId: "m", inputTokensEstimate: 1, maxOutputTokens: 10 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CreditsRefused);
    const friendly = (thrown as CreditsRefused).friendly;
    expect(normalizeRunError(friendly).summary).toBe(friendly);
    expect(normalizeRunError(friendly).summary).not.toContain("provider");
    expect(isTerminalModelSetupError(thrown)).toBe(true);
  });

  it("records the pause with the chat when the refused run finishes", async () => {
    const seen: unknown[][] = [];
    const recording = async (_sql: string, v: unknown[] = []) => (seen.push(v), [] as unknown[]);
    const hook = creditsRunHook(refusing, recording, async () => "bot1");
    await Promise.resolve().then(() => hook.observer({ userId: "u1", spaceId: "s1" }).beforeCall({ runId: "r1", provider: "p", modelId: "m", inputTokensEstimate: 1, maxOutputTokens: 10 })).catch(() => undefined);
    await hook.finished({ runId: "r1", spaceId: "s1", threadId: "t1", botId: "bot1" });
    expect(seen).toContainEqual(["bot1", "tenant_credits_exhausted", "r1", "t1", "s1", "u1"]);
  });
});
