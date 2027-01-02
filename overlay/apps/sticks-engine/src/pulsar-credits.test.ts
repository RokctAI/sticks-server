import { describe, expect, it } from "vitest";
import { acknowledgeCreditsBack, CreditsRefused, creditsState, creditsView, microsOf, topUp, topUpPacks, webCheckout, savedCards, payWithCard, removeCard, socketTransport, onCreditsRefused, recordCreditPause, recordRenewal, resumeAfterRenewal, RunCredits, settleLeftovers, stepCostUsd, type CreditsTransport } from "./pulsar-credits.js";

type Row = { run_id: string; block_micros: number; used_micros: number; usage: unknown; settled_at: Date | null };

function fakeDb() {
  const rows = new Map<string, Row>();
  const query = async (sql: string, v: unknown[] = []) => {
    if (sql.startsWith("INSERT")) rows.has(v[0] as string) || rows.set(v[0] as string, { run_id: v[0] as string, block_micros: v[1] as number, used_micros: 0, usage: null, settled_at: null });
    else if (sql.includes("SET used_micros")) Object.assign(rows.get(v[0] as string)!, { used_micros: v[1], usage: JSON.parse(v[2] as string) });
    else if (sql.includes("SET block_micros")) rows.get(v[0] as string)!.block_micros += v[1] as number;
    else if (sql.includes("SET settled_at")) rows.get(v[0] as string)!.settled_at = new Date();
    else if (sql.startsWith("SELECT")) return [...rows.values()].filter((r) => !r.settled_at);
    return [];
  };
  return { rows, query };
}

function fakePulsar(opts: { reserve?: number | string; extend?: number | string } = {}) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const settled = new Set<string>();
  const t: CreditsTransport = {
    call: async (path, body) => {
      calls.push([path, body]);
      if (path === "/credits/reserve") return typeof opts.reserve === "string" ? { ok: false, reason: opts.reserve } : { ok: true, block_micros: opts.reserve ?? 100_000 };
      if (path === "/credits/extend") return typeof opts.extend === "string" ? { ok: false, reason: opts.extend } : { ok: true, block_micros: opts.extend ?? 100_000 };
      settled.add(body.run as string);
      return { ok: true };
    },
  };
  return { t, calls, settled };
}

const run = { runId: "r1", stickId: "s1", userId: "u1" };

describe("credits from Pulsar (brief task 12)", () => {
  it("does not start a run Pulsar refuses, and says why", async () => {
    const p = fakePulsar({ reserve: "no credits left" });
    await expect(RunCredits.start(p.t, fakeDb().query, run)).rejects.toMatchObject({ reason: "no credits left" });
  });

  it("spends in memory and extends below 20 percent", async () => {
    const p = fakePulsar();
    const rc = await RunCredits.start(p.t, fakeDb().query, run);
    await rc.beforeCall({ maxCostUsd: 0.05 }); // 50,000 of 100,000
    expect(p.calls.filter(([c]) => c === "/credits/extend")).toHaveLength(0);
    await rc.beforeCall({ maxCostUsd: 0.04 }); // would leave 10 percent: extend first
    expect(p.calls.filter(([c]) => c === "/credits/extend")).toHaveLength(1);
  });

  it("finishes a step when the extend is refused, and throws credits exhausted once the block is spent", async () => {
    const p = fakePulsar({ extend: "limit reached" });
    const rc = await RunCredits.start(p.t, fakeDb().query, run);
    const step = await rc.beforeCall({ maxCostUsd: 0.09 });
    await rc.afterCall(step, { costUsd: 0.06 });
    const last = await rc.beforeCall({ maxCostUsd: 0.09 }); // 0.04 is left: the step may cost more than that
    await rc.afterCall(last, { costUsd: 0.05 });
    await expect(rc.beforeCall({ maxCostUsd: 0.01 })).rejects.toThrow(CreditsRefused);
    await rc.settle();
    expect(p.calls.at(-1)?.[1]).toMatchObject({ used_micros: 110_000 });
  });

  it("counts what the calls cost, not the most they could have cost", async () => {
    const p = fakePulsar({ reserve: 50_000, extend: 50_000 }); // a small block: 5 credits
    const rc = await RunCredits.start(p.t, fakeDb().query, run);
    for (let i = 0; i < 40; i++) await rc.afterCall(await rc.beforeCall({ maxCostUsd: 0.64 }), { costUsd: 0.003 });
    // 40 steps of 0.3 credit: 12 credits, so two or three blocks more, not one for each step
    expect(p.calls.filter(([c]) => c === "/credits/extend").length).toBeLessThanOrEqual(3);
    await rc.settle();
    expect(p.calls.at(-1)?.[1]).toMatchObject({ used_micros: 120_000 });
  });

  it("gives the block back what a failed call held, and stops at once when nothing is left", async () => {
    const p = fakePulsar({ extend: "limit reached" });
    const rc = await RunCredits.start(p.t, fakeDb().query, run);
    await rc.afterCall(await rc.beforeCall({ maxCostUsd: 0.3 }), null);
    const going = await rc.beforeCall({ maxCostUsd: 0.3 });
    await expect(rc.beforeCall({ maxCostUsd: 0.01 })).rejects.toThrow(CreditsRefused); // two at once: the first may use it all
    await rc.afterCall(going, { costUsd: 0.02 });
    await expect(rc.beforeCall({ maxCostUsd: 0.01 })).resolves.toBeTruthy();
  });

  it("settles a crashed run at boot, and a double settle is harmless", async () => {
    const p = fakePulsar();
    const db = fakeDb();
    const rc = await RunCredits.start(p.t, db.query, run);
    await rc.beforeCall({ maxCostUsd: 0.01 });
    await rc.afterCall("x", { inputTokens: 10, costUsd: 0.004 });
    // Crash: settle never called. Next boot:
    expect(await settleLeftovers(p.t, db.query)).toBe(1);
    expect(p.calls.at(-1)).toEqual(["/credits/settle", { run: "r1", used_micros: 4000, usage: { inputTokens: 10, costUsd: 0.004 } }]);
    expect(await settleLeftovers(p.t, db.query)).toBe(0);
    await rc.settle();
    await rc.settle();
    expect(p.calls.filter(([c]) => c === "/credits/settle")).toHaveLength(2); // boot once, run end once; Pulsar dedupes on run id
  });

  // Agent queue item 842: a step that is cut off has no bill of Anthropic's own.
  const opus = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }; // dollars for a million tokens
  const cutOff = { inputTokens: null, outputTokens: null, costUsd: null, pricingSnapshot: opus, countedTokens: { inputTokens: 20_000, outputTokens: 50 } } as unknown as Parameters<RunCredits["afterCall"]>[1];

  it("counts a stopped first step for what it read and wrote, not the most it could have cost", async () => {
    const p = fakePulsar();
    const rc = await RunCredits.start(p.t, fakeDb().query, run);
    await rc.afterCall(await rc.beforeCall({ maxCostUsd: 2.64 }), cutOff);
    await rc.settle();
    expect(p.calls.at(-1)?.[1]).toMatchObject({ used_micros: 5000 }); // 20,000 read cheaply and 50 written: half a credit
  });

  it("counts a stopped later step beside the ones before it", async () => {
    const p = fakePulsar();
    const rc = await RunCredits.start(p.t, fakeDb().query, run);
    await rc.afterCall(await rc.beforeCall({ maxCostUsd: 2.64 }), { costUsd: 0.03 });
    await rc.afterCall(await rc.beforeCall({ maxCostUsd: 2.64 }), cutOff);
    await rc.settle();
    expect(p.calls.at(-1)?.[1]).toMatchObject({ used_micros: 35_000 });
  });

  it("adds the answer written so far to a price that holds the prompt only", () => {
    const usage = { inputTokens: 1000, outputTokens: 1, costUsd: 0.00402, pricingSnapshot: opus };
    expect(stepCostUsd(usage)).toBeCloseTo(0.00402);
    expect(stepCostUsd({ ...usage, countedTokens: { inputTokens: 1000, outputTokens: 101 } })).toBeCloseTo(0.00602);
  });

  it("counts nothing for a step that never left, and one credit at most for one without a price", async () => {
    expect(stepCostUsd({ inputTokens: 0 })).toBe(0);
    const p = fakePulsar();
    const rc = await RunCredits.start(p.t, fakeDb().query, run);
    await rc.afterCall(await rc.beforeCall({ maxCostUsd: 2.64 }), { countedTokens: { inputTokens: 20_000, outputTokens: 50 } });
    await rc.afterCall(await rc.beforeCall({ maxCostUsd: 0.001 }), cutOff); // never over the most a step could cost
    expect(rc.usedMicros()).toBe(11_000);
  });

  it("counts an unknown cost as one credit", () => {
    expect(microsOf(undefined)).toBe(10_000);
    expect(microsOf(0.0000011)).toBe(2);
    expect(microsOf(0)).toBe(0);
  });

  it("shows friendly words, never the raw reason or our balance", () => {
    expect(new CreditsRefused("tenant_credits_exhausted").message).toContain("when your credits renew");
    expect(new CreditsRefused("stick_daily_cap").message).toContain("tomorrow");
    expect(new CreditsRefused("service_unavailable").message).toBe("Sticks is not available right now. Your work so far is saved. Please try again a little later.");
    expect(new CreditsRefused("platform balance 0.00 USD").message).not.toContain("USD");
    // A stopped plan (agent queue item 496): not "out of credits", since buying some would not help.
    expect(new CreditsRefused("plan_stopped").message).toContain("plan is not paid");
    expect(new CreditsRefused("plan_stopped").message).not.toContain("credit");
  });

  it("resumes Sticks stopped for credits when credits renew, not after an outage", async () => {
    const paused = new Map<string, string>();
    const query = async (sql: string, v: unknown[] = []) => {
      if (sql.startsWith("INSERT")) paused.set(v[0] as string, v[1] as string);
      else if (sql.startsWith("SELECT")) return [...paused].map(([bot_id, reason]) => ({ bot_id, reason }));
      else if (sql.startsWith("DELETE")) paused.delete(v[0] as string);
      return [];
    };
    expect(await recordCreditPause(query, "b1", "tenant_credits_exhausted")).toBe(true);
    expect(await recordCreditPause(query, "b2", "stick_daily_cap")).toBe(true);
    expect(await recordCreditPause(query, "b3", "service_unavailable")).toBe(false);
    expect(await recordCreditPause(query, "b4", "plan_stopped")).toBe(true);
    const woke: string[] = [];
    expect(await resumeAfterRenewal(query, "cycle", async (b) => void woke.push(b))).toEqual(["b1", "b4"]);
    expect(await resumeAfterRenewal(query, "day", async (b) => void woke.push(b))).toEqual(["b2"]);
    expect(paused.size).toBe(0);
  });
});

describe("credits state for the app", () => {
  type Paused = { reason: string; paused_at: Date };
  function memory() {
    const paused: Paused[] = [];
    let renewals: { cycle_at: Date | null; day_at: Date | null } | undefined;
    const query = async (sql: string, v: unknown[] = []) => {
      if (sql.startsWith("CREATE")) return [];
      if (sql.startsWith("SELECT reason, paused_at")) return paused.map((p) => ({ ...p }));
      if (sql.startsWith("SELECT cycle_at")) return renewals ? [renewals] : [];
      if (sql.startsWith("INSERT INTO sticks_credit_renewals")) {
        renewals = { cycle_at: (v[0] as Date | null) ?? renewals?.cycle_at ?? null, day_at: (v[1] as Date | null) ?? renewals?.day_at ?? null };
      } else if (sql.startsWith("DELETE FROM sticks_credit_paused")) paused.length = 0;
      return [];
    };
    return { paused, query };
  }
  const at = (n: number) => new Date(2026, 10, 30, 12, n);

  it("is ok with nothing paused, out after a pause, back after the renewal", async () => {
    const { paused, query } = memory();
    expect(await creditsState(query)).toEqual({ state: "ok" });
    paused.push({ reason: "tenant_credits_exhausted", paused_at: at(0) });
    expect(await creditsState(query)).toEqual({ state: "out" });
    await recordRenewal(query, "cycle", at(5));
    expect(await creditsState(query)).toEqual({ state: "back" });
  });

  it("a stopped plan is not shown as out of credits, and hides no real shortage", async () => {
    const { paused, query } = memory();
    paused.push({ reason: "plan_stopped", paused_at: at(0) });
    expect(await creditsState(query)).toEqual({ state: "ok" });
    await recordRenewal(query, "cycle", at(5));
    expect(await creditsState(query)).toEqual({ state: "ok" });
    paused.push({ reason: "tenant_credits_exhausted", paused_at: at(6) });
    expect(await creditsState(query)).toEqual({ state: "out" });
  });

  it("a day renewal does not bring tenant credits back, a cycle renewal does", async () => {
    const { paused, query } = memory();
    paused.push({ reason: "tenant_credits_exhausted", paused_at: at(0) });
    await recordRenewal(query, "day", at(5));
    expect((await creditsState(query)).state).toBe("out");
    await recordRenewal(query, "cycle", at(6));
    expect((await creditsState(query)).state).toBe("back");
  });

  it("a renewal from before the pause does not count", async () => {
    const { paused, query } = memory();
    await recordRenewal(query, "all", at(0));
    paused.push({ reason: "tenant_credits_exhausted", paused_at: at(9) });
    expect((await creditsState(query)).state).toBe("out");
  });

  it("Continue clears the pauses only once credits are back", async () => {
    const { paused, query } = memory();
    paused.push({ reason: "tenant_credits_exhausted", paused_at: at(0) });
    expect(await acknowledgeCreditsBack(query)).toBe(false);
    expect(paused).toHaveLength(1);
    await recordRenewal(query, "cycle", at(5));
    expect(await acknowledgeCreditsBack(query)).toBe(true);
    expect(paused).toHaveLength(0);
    expect((await creditsState(query)).state).toBe("ok");
  });

  it("a refused run records its pause and hands back the friendly text", async () => {
    const calls: unknown[][] = [];
    const query = async (_sql: string, v: unknown[] = []) => {
      calls.push(v);
      return [];
    };
    const text = await onCreditsRefused(query, "b1", new CreditsRefused("tenant_credits_exhausted"));
    expect(text).toContain("You have used all your credits");
    expect(calls.some((v) => v[0] === "b1")).toBe(true);
  });
});

describe("credits view with Pulsar's balance", () => {
  function memoryDb() {
    const paused: Array<{ reason: string; paused_at: Date }> = [];
    const query = async (sql: string) => {
      if (sql.startsWith("SELECT reason, paused_at")) return paused.map((p) => ({ ...p }));
      return [];
    };
    return { paused, query };
  }
  const answering = (answer: Awaited<ReturnType<CreditsTransport["call"]>> | Error): CreditsTransport => ({
    call: async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });

  it("is ok with no transport", async () => {
    const { query } = memoryDb();
    expect(await creditsView(query)).toEqual({ state: "ok" });
  });

  it("is low when Pulsar says so and nothing is paused, and gives renews_at", async () => {
    const { query } = memoryDb();
    expect(await creditsView(query, answering({ ok: true, low: true, renews_at: "2026-12-15T00:00:00Z" }))).toEqual({ state: "low", renews_at: "2026-12-15T00:00:00Z" });
    expect(await creditsView(query, answering({ ok: true, low: true, used_percent: 85 }))).toEqual({ state: "low", percent: 85 });
  });

  it("gives renews_at but stays ok when the balance is fine", async () => {
    const { query } = memoryDb();
    expect(await creditsView(query, answering({ ok: true, low: false, renews_at: "2026-12-15T00:00:00Z" }))).toEqual({ state: "ok", renews_at: "2026-12-15T00:00:00Z" });
  });

  it("out wins over low", async () => {
    const { paused, query } = memoryDb();
    paused.push({ reason: "tenant_credits_exhausted", paused_at: new Date() });
    expect((await creditsView(query, answering({ ok: true, low: true }))).state).toBe("out");
  });

  it("is out only while the credits are used up: what other runs held and gave back counts", async () => {
    const { paused, query } = memoryDb();
    paused.push({ reason: "tenant_credits_exhausted", paused_at: new Date() });
    // A tenth of 300 credits is left: low, not out. With more, nothing to say.
    expect(await creditsView(query, answering({ ok: true, low: true, balance_micros: 300_000, used_percent: 90 }))).toEqual({ state: "low", balance: 30, percent: 90 });
    expect((await creditsView(query, answering({ ok: true, low: false, balance_micros: 2_000_000 }))).state).toBe("ok");
    // Too little for any run to start, none, or owed: out.
    for (const balance_micros of [49_999, 0, -20_000]) expect((await creditsView(query, answering({ ok: true, low: true, balance_micros }))).state).toBe("out");
  });

  it("falls back to the plain state when Pulsar is unreachable or refuses", async () => {
    const { query } = memoryDb();
    expect(await creditsView(query, answering(new Error("socket down")))).toEqual({ state: "ok" });
    expect(await creditsView(query, answering({ ok: false, reason: "service_unavailable" }))).toEqual({ state: "ok" });
  });
});

describe("top-up packs (Ray, 2026-12-01)", () => {
  const recording = (answer: Awaited<ReturnType<CreditsTransport["call"]>> | Error) => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const t: CreditsTransport = {
      call: async (path, body) => {
        calls.push({ path, body });
        if (answer instanceof Error) throw answer;
        return answer;
      },
    };
    return { t, calls };
  };

  it("lists Pulsar's packs and drops broken rows", async () => {
    const { t } = recording({ ok: true, packs: [{ product_id: "credits_500", credits: 500 }, { product_id: "", credits: 5 }, { product_id: "x", credits: 0 }] });
    expect(await topUpPacks(t)).toEqual([{ product_id: "credits_500", credits: 500 }]);
  });

  it("asks Pulsar for a web checkout and hands back the order and the PayFast form", async () => {
    const checkout = { url: "https://www.payfast.co.za/eng/process", fields: { amount: "50.00" } };
    const { t, calls } = recording({ ok: true, order: "pf:abc", checkout });
    expect(await webCheckout(t, "credits_500")).toEqual({ ok: true, order: "pf:abc", checkout });
    expect(calls).toEqual([{ path: "/credits/checkout", body: { product_id: "credits_500" } }]);
    expect(await webCheckout(t, "")).toEqual({ ok: false, reason: "bad_request" });
    expect(await webCheckout(undefined, "credits_500")).toEqual({ ok: false, reason: "service_unavailable" });
    expect(await webCheckout(recording({ ok: false, reason: "unknown_pack" }).t, "x")).toEqual({ ok: false, reason: "unknown_pack" });
  });

  it("web checkout asks the hub to save the card only when told to", async () => {
    const checkout = { url: "https://www.payfast.co.za/eng/process", fields: {} };
    const { t, calls } = recording({ ok: true, order: "pf:abc", checkout });
    await webCheckout(t, "credits_500", true);
    expect(calls).toEqual([{ path: "/credits/checkout", body: { product_id: "credits_500", save_card: true } }]);
  });

  it("lists saved cards as handles and drops entries without one", async () => {
    const { t } = recording({ ok: true, cards: [{ card: "c1", label: "Card saved 1 Dec 2026", default: true }, { card: "", label: "x", default: false }] });
    expect(await savedCards(t)).toEqual([{ card: "c1", label: "Card saved 1 Dec 2026", default: true }]);
    expect(await savedCards()).toEqual([]);
  });

  it("pays for a pack with a saved card and passes declines and pending orders on", async () => {
    const { t, calls } = recording({ ok: true, added_micros: 5_000_000, balance_micros: 7_000_000, order: "pf:o1" });
    expect(await payWithCard(t, "credits_500", "c1", "tap-1", "u1")).toEqual({ ok: true, added: 500, balance: 700, order: "pf:o1" });
    expect(calls).toEqual([{ path: "/credits/pay_card", body: { product_id: "credits_500", card: "c1", key: "tap-1", user: "u1" } }]);
    expect(await payWithCard(recording({ ok: false, reason: "pending", order: "pf:o2" }).t, "credits_500", "c1", "k", "u1"))
      .toEqual({ ok: false, reason: "pending", order: "pf:o2" });
    expect(await payWithCard(t, "credits_500", "c1", "", "u1")).toEqual({ ok: false, reason: "bad_request" });
    expect(await removeCard(recording({ ok: true }).t, "c1")).toEqual({ ok: true });
  });

  it("the socket transport passes every field of Pulsar's answer on (packs were dropped before)", async () => {
    const { createServer } = await import("node:http");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const socketPath = join(mkdtempSync(join(tmpdir(), "pc-")), "s.sock");
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, packs: [{ product_id: "credits_500", credits: 500 }], added_micros: 7 }));
    });
    await new Promise<void>((r) => server.listen(socketPath, r));
    try {
      const r = await socketTransport(socketPath, "secret").call("/credits/packs", {});
      expect(r.packs).toEqual([{ product_id: "credits_500", credits: 500 }]);
      expect(r.added_micros).toBe(7);
    } finally {
      server.close();
    }
  });

  it("has no packs without Pulsar or when it fails", async () => {
    expect(await topUpPacks()).toEqual([]);
    expect(await topUpPacks(recording(new Error("down")).t)).toEqual([]);
  });

  it("sends the Play token to Pulsar and answers in credits", async () => {
    const { t, calls } = recording({ ok: true, added_micros: 15_000_000, balance_micros: 16_200_000 });
    expect(await topUp(t, "credits_1500", "tok", "u1")).toEqual({ ok: true, added: 1500, balance: 1620 });
    expect(calls).toEqual([{ path: "/credits/top_up", body: { product_id: "credits_1500", purchase_token: "tok", user: "u1" } }]);
  });

  it("passes on a refusal and refuses a missing token without calling Pulsar", async () => {
    expect(await topUp(recording({ ok: false, reason: "token_invalid" }).t, "p", "tok", "u")).toEqual({ ok: false, reason: "token_invalid" });
    const r = recording({ ok: true });
    expect(await topUp(r.t, "p", "", "u")).toEqual({ ok: false, reason: "bad_request" });
    expect(r.calls).toEqual([]);
    expect(await topUp(undefined, "p", "tok", "u")).toEqual({ ok: false, reason: "service_unavailable" });
  });

  it("the view carries the balance in credits", async () => {
    const query = async () => [];
    expect(await creditsView(query, recording({ ok: true, low: false, balance_micros: 1_205_000 }).t)).toEqual({ state: "ok", balance: 120 });
  });
});

describe("credits state per tenant on a shared engine", () => {
  // Bots b1 (orgA) and b2 (orgB) are both paused; renewals and acks for one tenant leave the other alone.
  function shared() {
    const orgOf: Record<string, string> = { b1: "orgA", b2: "orgB" };
    const paused = new Map<string, { reason: string; paused_at: Date }>([
      ["b1", { reason: "tenant_credits_exhausted", paused_at: new Date(1000) }],
      ["b2", { reason: "tenant_credits_exhausted", paused_at: new Date(1000) }],
    ]);
    const renewals = new Map<string, Date>();
    const mine = (org: unknown) => [...paused.entries()].filter(([b]) => orgOf[b] === org);
    const query = async (sql: string, v: unknown[] = []) => {
      if (sql.startsWith("CREATE") || sql.startsWith("ALTER")) return [];
      if (sql.startsWith("SELECT reason, paused_at FROM sticks_credit_paused WHERE")) return mine(v[0]).map(([, p]) => p);
      if (sql.includes("FROM sticks_credit_paused WHERE") && sql.startsWith("SELECT bot_id"))
        return mine(v[0]).map(([b, p]) => ({ bot_id: b, reason: p.reason, run_id: null, thread_id: null, space_id: null, user_id: null }));
      if (sql.startsWith("SELECT cycle_at, day_at FROM sticks_credit_renewals WHERE id = 1")) return [];
      if (sql.startsWith("SELECT cycle_at, day_at FROM sticks_credit_renewals_org")) return renewals.has(v[0] as string) ? [{ cycle_at: renewals.get(v[0] as string), day_at: null }] : [];
      if (sql.startsWith("INSERT INTO sticks_credit_renewals_org")) return void renewals.set(v[2] as string, v[0] as Date), [];
      if (sql.startsWith("DELETE FROM sticks_credit_paused WHERE bot_id IN")) return void mine(v[0]).forEach(([b]) => paused.delete(b)), [];
      if (sql.startsWith("DELETE FROM sticks_credit_paused WHERE bot_id = $1")) return void paused.delete(v[0] as string), [];
      throw new Error(`unexpected: ${sql}`);
    };
    return { paused, query };
  }

  it("a renewal for one tenant brings back only that tenant, and its ack clears only its Sticks", async () => {
    const { paused, query } = shared();
    await recordRenewal(query, "cycle", new Date(5000), "orgA");
    expect((await creditsState(query, "orgA")).state).toBe("back");
    expect((await creditsState(query, "orgB")).state).toBe("out");
    expect(await acknowledgeCreditsBack(query, "orgB")).toBe(false);
    expect(await acknowledgeCreditsBack(query, "orgA")).toBe(true);
    expect([...paused.keys()]).toEqual(["b2"]);
  });

  it("wakes only the renewed tenant's Sticks", async () => {
    const { query } = shared();
    expect(await resumeAfterRenewal(query, "cycle", async () => {}, "orgB")).toEqual(["b2"]);
  });
});
