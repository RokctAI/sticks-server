import { describe, expect, it } from "vitest";
import { acknowledgeCreditsBack, CreditsRefused, creditsState, creditsView, microsOf, topUp, topUpPacks, webCheckout, socketTransport, onCreditsRefused, recordCreditPause, recordRenewal, resumeAfterRenewal, RunCredits, settleLeftovers, type CreditsTransport } from "./pulsar-credits.js";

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

  it("throws credits exhausted when the extend is refused and the block is spent", async () => {
    const p = fakePulsar({ extend: "limit reached" });
    const rc = await RunCredits.start(p.t, fakeDb().query, run);
    await expect(rc.beforeCall({ maxCostUsd: 0.09 })).rejects.toThrow(CreditsRefused);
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

  it("counts an unknown cost as one credit", () => {
    expect(microsOf(undefined)).toBe(10_000);
    expect(microsOf(0.0000011)).toBe(2);
  });

  it("shows friendly words, never the raw reason or our balance", () => {
    expect(new CreditsRefused("tenant_credits_exhausted").message).toContain("when your credits renew");
    expect(new CreditsRefused("stick_daily_cap").message).toContain("tomorrow");
    expect(new CreditsRefused("service_unavailable").message).toBe("Sticks is not available right now. Your work so far is saved. Please try again a little later.");
    expect(new CreditsRefused("platform balance 0.00 USD").message).not.toContain("USD");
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
    const woke: string[] = [];
    expect(await resumeAfterRenewal(query, "cycle", async (b) => void woke.push(b))).toEqual(["b1"]);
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
