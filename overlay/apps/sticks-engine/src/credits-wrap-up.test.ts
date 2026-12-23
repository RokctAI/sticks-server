import { afterEach, describe, expect, it } from "vitest";
import { sticksTurnSteer, sticksTurnSteers } from "../../../packages/adapters/src/runtime/pi/tools/turn-budget.ts";
import { creditsRunHook } from "./credits-run-hook.js";
import { hubAllowsCredit, isHubOrg, WRAP_UP_NOTE, wrapUpDue, wrapUpPercent } from "./credits-wrap-up.js";
import { keepGoingAfterRun, type KeepGoingDeps } from "./keep-going-wiring.js";
import { CreditsRefused, creditsState, type CreditsAnswer, type CreditsTransport } from "./pulsar-credits.js";

const call = (runId: string, maxCostUsd = 0.01) => ({ runId, provider: "p", modelId: "m", inputTokensEstimate: 1, maxOutputTokens: 10, maxCostUsd });
const settle = () => new Promise((r) => setTimeout(r, 0));

/** A Pulsar with a balance; reserve and extend give 100 credits each time. */
function pulsar(balance: { balance_micros?: number; used_percent?: number; run_on_credit?: boolean }) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const t: CreditsTransport = {
    call: async (path, body): Promise<CreditsAnswer> => {
      calls.push({ path, body });
      if (path === "/credits/balance") return { ok: true, ...balance };
      if (path === "/credits/reserve" || path === "/credits/extend") return { ok: true, block_micros: 1_000_000 };
      return { ok: true };
    },
  };
  return { t, calls };
}

/** SQL stand-in: the Stick's organization, and every write kept. */
function db() {
  const writes: Array<{ sql: string; v: unknown[] }> = [];
  const query = async (sql: string, v: unknown[] = []) => {
    if (sql.includes(`AS org FROM bots`)) return [{ org: "org1" }];
    writes.push({ sql, v });
    return [] as unknown[];
  };
  return { query, writes };
}

describe("when Sticks wrap up", () => {
  it("wraps up at the percent, when less than two big runs are left, and when nothing is left", () => {
    expect(wrapUpDue({ usedPercent: 89, percent: 90 })).toBe(false);
    expect(wrapUpDue({ usedPercent: 90, percent: 90 })).toBe(true);
    expect(wrapUpDue({ usedPercent: 50, balanceMicros: 150, bigRunMicros: 100, percent: 90 })).toBe(true);
    expect(wrapUpDue({ usedPercent: 50, balanceMicros: 250, bigRunMicros: 100, percent: 90 })).toBe(false);
    expect(wrapUpDue({ balanceMicros: 0, percent: 90 })).toBe(true);
    expect(wrapUpDue({ percent: 90 })).toBe(false);
  });

  it("reads the percent from the environment, between 50 and 99", () => {
    expect(wrapUpPercent(undefined)).toBe(90);
    expect(wrapUpPercent("85")).toBe(85);
    expect(wrapUpPercent("100")).toBe(90);
    expect(wrapUpPercent("abc")).toBe(90);
  });
});

describe("a run near the credit limit", () => {
  afterEach(() => sticksTurnSteers.splice(0));

  it("is asked once to wrap up after its tools, held from keep-going, and paused at its finish", async () => {
    const { t, calls } = pulsar({ used_percent: 92, balance_micros: 500_000 });
    const { query, writes } = db();
    const hook = creditsRunHook(t, query, async () => "bot1");
    sticksTurnSteers.push(hook.steer);
    await hook.observer({ userId: "u1", spaceId: "s1" }).beforeCall(call("r1"));
    await settle();
    expect(calls.find((c) => c.path === "/credits/balance")?.body).toEqual({ run: "r1" });
    expect(sticksTurnSteer("r1")).toBe(WRAP_UP_NOTE);
    expect(sticksTurnSteer("r1")).toBeUndefined();
    expect(hook.holding("r1")).toBe(true);
    await hook.finished({ runId: "r1", spaceId: "s1", threadId: "t1", botId: "bot1" });
    expect(writes.some((w) => w.sql.includes("INSERT INTO sticks_credit_paused") && w.v[1] === "credits_wrap_up" && w.v[3] === "t1")).toBe(true);
  });

  it("is left alone below the percent", async () => {
    const { t } = pulsar({ used_percent: 40, balance_micros: 50_000_000 });
    const hook = creditsRunHook(t, db().query, async () => "bot1");
    await hook.observer({ userId: "u1", spaceId: "s1" }).beforeCall(call("r1"));
    await settle();
    expect(hook.steer({ runId: "r1" })).toBeUndefined();
    expect(hook.holding("r1")).toBe(false);
  });

  it("is not asked to wrap up when the hub lets the tenant run on credit", async () => {
    const { t } = pulsar({ used_percent: 99, balance_micros: 0, run_on_credit: true });
    const hook = creditsRunHook(t, db().query, async () => "bot1");
    await hook.observer({ userId: "u1", spaceId: "s1" }).beforeCall(call("r1"));
    await settle();
    expect(hook.steer({ runId: "r1" })).toBeUndefined();
  });

  it("keep-going does not push a Stick on after a run that wrapped up", async () => {
    const deps = { creditsHold: () => true, onDuty: async () => true } as unknown as KeepGoingDeps;
    expect(await keepGoingAfterRun(deps, { runId: "r1", outcome: "completed", spaceId: "s1", threadId: "t1", botId: "b1" })).toBe("credits wrap-up");
  });
});

describe("a run at zero", () => {
  it("stops before its next model call instead of asking for more", async () => {
    const { t, calls } = pulsar({ used_percent: 100, balance_micros: 0 });
    const hook = creditsRunHook(t, db().query, async () => "bot1");
    const observer = hook.observer({ userId: "u1", spaceId: "s1" });
    // The block is 1,000,000 micros; each call may cost 300,000 and does. The third one would need an extend and spends
    // the block instead, and so does the fourth, which is a step that is finished; then there is nothing left.
    for (let i = 0; i < 4; i++) {
      const id = await observer.beforeCall(call("r1", 0.3));
      await observer.afterCall(id, { costUsd: 0.3 } as never);
    }
    await expect(observer.beforeCall(call("r1", 0.3))).rejects.toBeInstanceOf(CreditsRefused);
    expect(calls.some((c) => c.path === "/credits/extend")).toBe(false);
  });

  it("never adds more to the block than is left", async () => {
    const { t } = pulsar({ used_percent: 95, balance_micros: 400_000 });
    const { query, writes } = db();
    const hook = creditsRunHook(t, query, async () => "bot1");
    const observer = hook.observer({ userId: "u1", spaceId: "s1" });
    for (let i = 0; i < 3; i++) await observer.beforeCall(call("r1", 0.3));
    // Pulsar gave a 1,000,000 block on the extend, but only the 400,000 left was added.
    const added = writes.filter((w) => w.sql.startsWith("UPDATE sticks_credit_runs SET block_micros")).map((w) => w.v[1]);
    expect(added).toEqual([400_000]);
  });

  it("asks for more as before when the hub lets the tenant run on credit", async () => {
    const { t, calls } = pulsar({ used_percent: 100, balance_micros: 0, run_on_credit: true });
    const hook = creditsRunHook(t, db().query, async () => "bot1");
    const observer = hook.observer({ userId: "u1", spaceId: "s1" });
    for (let i = 0; i < 4; i++) await observer.beforeCall(call("r1", 0.3));
    expect(calls.some((c) => c.path === "/credits/extend")).toBe(true);
  });
});

describe("the app's view while Sticks wrap up", () => {
  const paused = (reason: string) => async (sql: string) => {
    if (sql.startsWith("SELECT reason, paused_at")) return [{ reason, paused_at: new Date() }];
    return [] as unknown[];
  };
  it("is low, not out, while only wrapped-up Sticks wait", async () => {
    expect((await creditsState(paused("credits_wrap_up"))).state).toBe("low");
    expect((await creditsState(paused("tenant_credits_exhausted"))).state).toBe("out");
  });
});

describe("who decides on running on credit", () => {
  it("is the hub, and only an explicit true lets a tenant run on credit", () => {
    expect(hubAllowsCredit({ run_on_credit: true })).toBe(true);
    expect(hubAllowsCredit({ run_on_credit: "true" })).toBe(false);
    expect(hubAllowsCredit({})).toBe(false);
    expect(hubAllowsCredit(undefined)).toBe(false);
  });

  it("wraps up as usual when the hub says nothing about credit", async () => {
    const { t } = pulsar({ used_percent: 95, balance_micros: 500_000 });
    const hook = creditsRunHook(t, db().query, async () => "bot1");
    await hook.observer({ userId: "u1", spaceId: "s1" }).beforeCall(call("r1"));
    await settle();
    expect(hook.steer({ runId: "r1" })).toBe(WRAP_UP_NOTE);
  });
});

describe("the hub", () => {
  const hubDb = () => {
    const base = db();
    const query = async (sql: string, v: unknown[] = []) => {
      if (sql.includes("FROM sticks_tenants WHERE platform")) return v[0] === "org1" ? [{ "?column?": 1 }] : [];
      return base.query(sql, v);
    };
    return { query, writes: base.writes };
  };

  it("is the organization of the tenant marked as the platform's own, or every organization on the hub's own engine", async () => {
    expect(await isHubOrg(hubDb().query, "org1", {})).toBe(true);
    expect(await isHubOrg(hubDb().query, "org2", {})).toBe(false);
    expect(await isHubOrg(db().query, "org2", { STICKS_TENANT: "hub" })).toBe(true);
    expect(await isHubOrg(db().query, "org2", { STICKS_TENANT: "acme" })).toBe(false);
  });

  it("never wraps up and never stops at zero, whatever the balance says", async () => {
    const { t, calls } = pulsar({ used_percent: 100, balance_micros: 0 });
    const hook = creditsRunHook(t, hubDb().query, async () => "bot1");
    const observer = hook.observer({ userId: "hub/Administrator", spaceId: "s1" });
    for (let i = 0; i < 4; i++) await observer.beforeCall(call("r1", 0.3));
    await settle();
    expect(hook.steer({ runId: "r1" })).toBeUndefined();
    expect(hook.holding("r1")).toBe(false);
    expect(calls.some((c) => c.path === "/credits/balance")).toBe(false);
    expect(calls.some((c) => c.path === "/credits/extend")).toBe(true);
  });

  it("has no assigned share for its Sticks", async () => {
    const { t } = pulsar({ used_percent: 100, balance_micros: 0 });
    const { query, writes } = hubDb();
    const hook = creditsRunHook(t, query, async () => "bot1");
    await hook.observer({ userId: "hub/Administrator", spaceId: "s1" }).beforeCall(call("r1"));
    expect(writes.some((w) => w.sql.includes("FROM sticks_assignments"))).toBe(false);
  });
});
