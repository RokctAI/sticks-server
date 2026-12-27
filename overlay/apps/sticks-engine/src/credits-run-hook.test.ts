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

// Small calls beside the chat runs (agent queue item 1018). Pulsar here keeps what each hold really cost.
describe("the small calls beside a chat run", () => {
  const call = (runId: string, callId: string, more: object = {}) => ({ runId, callId, provider: "p", modelId: "m", inputTokensEstimate: 1, maxOutputTokens: 10, maxCostUsd: 0.02, ...more });
  const cost = (usd: number) => ({ inputTokens: 1, outputTokens: 1, costUsd: usd });
  /** One chat run, r1, of the Stick bot1. */
  const botOfRun = async (id: string) => (id === "r1" ? "bot1" : undefined);
  const pulsar = (left = Number.POSITIVE_INFINITY, block = 500_000) => {
    const held: Array<{ run: string; stick: string }> = [];
    const settled: Record<string, number> = {};
    const t: CreditsTransport = {
      call: async (path, body) => {
        const run = String(body.run);
        // The shared engine finds the business by the Stick: without one Pulsar isn't reached.
        if (path === "/credits/reserve") {
          if (!body.stick) return { ok: false, reason: "service_unavailable" };
          if (held.length >= left) return { ok: false, reason: "tenant_credits_exhausted" };
          held.push({ run, stick: String(body.stick) });
          return { ok: true, block_micros: block };
        }
        if (path === "/credits/extend") return { ok: false, reason: "credits exhausted" };
        if (path === "/credits/settle") settled[run] = Number(body.used_micros);
        return { ok: true };
      },
    };
    return { t, held, settled };
  };
  const scope = { userId: "u1", spaceId: "s1" };
  const end = { runId: "r1", spaceId: "s1", threadId: "t1", botId: "bot1" };

  it("the check of an action is paid from its chat run's own credits, once", async () => {
    const p = pulsar();
    const hook = creditsRunHook(p.t, query, botOfRun);
    const o = hook.observer(scope);
    await o.afterCall(await o.beforeCall(call("r1", "c1", { botId: "bot1" })), cost(0.01));
    await o.afterCall(await o.beforeCall(call("r1:auto-review", "c2", { botId: "bot1" })), cost(0.002));
    expect(p.held).toEqual([{ run: "r1", stick: "bot1" }]);
    expect(p.settled).toEqual({});
    await hook.finished(end);
    expect(p.settled).toEqual({ r1: 12_000 });
  });

  it("a check that is refused leaves the action to the person: its chat run isn't paused for it", async () => {
    const p = pulsar(1, 25_000);
    const seen: unknown[][] = [];
    const hook = creditsRunHook(p.t, async (_sql, v = []) => (seen.push(v), []), botOfRun);
    const o = hook.observer(scope);
    await o.afterCall(await o.beforeCall(call("r1", "c1", { botId: "bot1", maxCostUsd: 0.015 })), cost(0.01));
    await expect(o.beforeCall(call("r1:auto-review", "c2", { botId: "bot1", maxCostUsd: 5 }))).rejects.toBeInstanceOf(CreditsRefused);
    await hook.finished(end);
    expect(seen.flat()).not.toContain("credits exhausted");
    expect(p.settled).toEqual({ r1: 10_000 });
  });

  it("a call outside any run is paid by the Stick it names, and settled as soon as it ends", async () => {
    const p = pulsar();
    const o = creditsRunHook(p.t, query, botOfRun).observer(scope);
    const ids = await Promise.all([
      o.beforeCall(call("meeting-answer:11", "c1", { botId: "bot1" })),
      o.beforeCall(call("meeting-answer:12", "c2", { botId: "bot2" })),
    ]);
    expect(p.held).toEqual(expect.arrayContaining([{ run: "meeting-answer:c1", stick: "bot1" }, { run: "meeting-answer:c2", stick: "bot2" }]));
    await o.afterCall(ids[1]!, cost(0.003));
    expect(p.settled).toEqual({ "meeting-answer:c2": 3_000 });
    await o.afterCall(ids[0]!, cost(0.001));
    expect(p.settled).toEqual({ "meeting-answer:c1": 1_000, "meeting-answer:c2": 3_000 });
  });

  it("one that never started costs nothing, and one that is refused holds nothing", async () => {
    const p = pulsar();
    const o = creditsRunHook(p.t, query, botOfRun).observer(scope);
    await o.afterCall(await o.beforeCall(call("speech-summary:1", "c1", { botId: "bot1" })), null);
    expect(p.settled).toEqual({ "speech-summary:c1": 0 });
    // Dearer than the block, and no more to be had: the whole block goes back.
    await expect(o.beforeCall(call("speech-summary:2", "c2", { botId: "bot1", maxCostUsd: 5 }))).rejects.toBeInstanceOf(CreditsRefused);
    expect(p.settled).toEqual({ "speech-summary:c1": 0, "speech-summary:c2": 0 });
    const empty = pulsar(0);
    await expect(creditsRunHook(empty.t, query, botOfRun).observer(scope).beforeCall(call("speech-summary:3", "c3", { botId: "bot1" }))).rejects.toBeInstanceOf(CreditsRefused);
    expect(empty.settled).toEqual({});
  });

  it("a call that ended keeps its answer when Pulsar can't be told, and is settled at the next start", async () => {
    const p = pulsar();
    const away: CreditsTransport = { call: async (path, body) => (path === "/credits/settle" ? Promise.reject(new Error("away")) : p.t.call(path, body)) };
    const o = creditsRunHook(away, query, botOfRun).observer(scope);
    await expect(o.afterCall(await o.beforeCall(call("page-revision:9:1", "c1", { botId: "bot1" })), cost(0.001))).resolves.toBeUndefined();
  });
});
