import { describe, expect, it } from "vitest";
import { NOTE_CHECK_TAIL } from "../../../packages/adapters/src/approvals/auto-review.ts";
import { normalizeRunError } from "../../../packages/core/src/runs/run-error.ts";
import { isTerminalModelSetupError } from "../../../packages/adapters/src/runs/turn/run-model.ts";
import { creditsRunHook, NOTE_CHECK } from "./credits-run-hook.js";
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

describe("the check of a note that a Stick keeps (patch 0166)", () => {
  const call = (runId: string, callId: string, maxCostUsd = 0.01) => ({ runId, callId, provider: "p", modelId: "m", inputTokensEstimate: 1, maxOutputTokens: 10, maxCostUsd });
  const botOfRun = async (id: string) => (id === "r1" ? "bot1" : undefined);
  const scope = { userId: "u1", spaceId: "s1" };
  const pulsar = (settled: number[]): CreditsTransport => ({
    call: async (path, body) => {
      if (path === "/credits/reserve") return body.stick ? { ok: true, block_micros: 50_000 } : { ok: false, reason: "service_unavailable" };
      if (path === "/credits/extend") return { ok: false, reason: "credits exhausted" };
      if (path === "/credits/settle") settled.push(Number(body.used_micros));
      return { ok: true };
    },
  });

  it("is paid once, from its run's credits; the check of any other step is refused as before", async () => {
    expect(NOTE_CHECK).toBe(NOTE_CHECK_TAIL);
    const settled: number[] = [];
    const hook = creditsRunHook(pulsar(settled), query, botOfRun);
    const o = hook.observer(scope);
    await o.afterCall(await o.beforeCall(call("r1", "c1")), { inputTokens: 1, outputTokens: 1, costUsd: 0.01 });
    await o.afterCall(await o.beforeCall(call(`r1${NOTE_CHECK}`, "c2")), { inputTokens: 1, outputTokens: 1, costUsd: 0.002 });
    await expect(o.beforeCall(call("r1:auto-review", "c3"))).rejects.toBeInstanceOf(CreditsRefused);
    await hook.finished({ runId: "r1", spaceId: "s1", threadId: "t1", botId: "bot1" });
    expect(settled).toEqual([12_000]);
  });

  it("without credits for it the run is not paused", async () => {
    const seen: unknown[][] = [];
    const hook = creditsRunHook(pulsar([]), async (_sql, v = []) => (seen.push(v), []), botOfRun);
    const o = hook.observer(scope);
    await o.beforeCall(call("r1", "c1", 0.05)); // all that is left
    await expect(o.beforeCall(call(`r1${NOTE_CHECK}`, "c2"))).rejects.toBeInstanceOf(CreditsRefused);
    await hook.finished({ runId: "r1", spaceId: "s1", threadId: "t1", botId: "bot1" });
    expect(seen.flat()).not.toContain("credits exhausted");
  });
});

describe("the summary of a long chat", () => {
  const call = (runId: string, operationKind?: "compaction") => ({ runId, ...(operationKind ? { operationKind } : {}), provider: "p", modelId: "m", inputTokensEstimate: 1, maxOutputTokens: 10 });
  /** The shared engine: a call that names no Stick finds no business, so Pulsar isn't reached. */
  const shared: CreditsTransport = {
    call: async (path, body) => (path === "/credits/reserve" && !body.stick ? { ok: false, reason: "service_unavailable" } : { ok: true, block_micros: 500_000 }),
  };
  it("is no run of anybody: it is let through and nothing is reserved, also with no credits left", async () => {
    for (const t of [shared, refusing]) {
      const asked: string[] = [];
      const hook = creditsRunHook({ call: (path, body) => (asked.push(path), t.call(path, body)) }, query, async () => undefined);
      const observer = hook.observer({ userId: "u1", spaceId: "s1" });
      expect(await observer.beforeCall(call("compact:t1:-1", "compaction"))).toBe("unmetered");
      await observer.afterCall("unmetered", null);
      expect(asked).toEqual([]);
    }
  });
  it("a chat run still reserves, and a run that nobody knows is still refused", async () => {
    const known = creditsRunHook(shared, query, async () => "bot1").observer({ userId: "u1", spaceId: "s1" });
    expect(await known.beforeCall(call("r1"))).not.toBe("unmetered");
    const unknown = creditsRunHook(shared, query, async () => undefined).observer({ userId: "u1", spaceId: "s1" });
    await expect(Promise.resolve().then(() => unknown.beforeCall(call("r2")))).rejects.toBeInstanceOf(CreditsRefused);
  });
});

describe("a run that a person stops (agent queue item 842)", () => {
  it("is settled without a finish, once its last step is counted, and only once", async () => {
    const settled: unknown[] = [];
    const paying: CreditsTransport = {
      call: async (path, body) => {
        if (path === "/credits/settle") settled.push(body.used_micros);
        return { ok: true, block_micros: 100_000 };
      },
    };
    let stopped: string[] = [];
    const runs = async (sql: string, v: unknown[] = []) => (sql.startsWith("SELECT id FROM runs") ? stopped.filter((id) => (v[0] as string[]).includes(id)).map((id) => ({ id })) : []);
    const hook = creditsRunHook(paying, runs, async () => "bot1");
    const observer = hook.observer({ userId: "u1", spaceId: "s1" });
    const step = await observer.beforeCall({ runId: "r1", provider: "p", modelId: "m", inputTokensEstimate: 1, maxOutputTokens: 10, maxCostUsd: 0.5 } as never);
    expect(await hook.settleStopped()).toBe(0); // still at work
    stopped = ["r1"];
    expect(await hook.settleStopped()).toBe(0); // its step isn't counted yet
    await observer.afterCall(step as string, { costUsd: 0.02 } as never);
    expect(await hook.settleStopped()).toBe(1);
    expect(await hook.settleStopped()).toBe(0);
    expect(settled).toEqual([20_000]);
  });
});
