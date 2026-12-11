import { describe, expect, it } from "vitest";
import { creditCapReached, overCap } from "./assigned-credits.js";
import type { CreditsTransport } from "./pulsar-credits.js";

const balance = (micros: number): CreditsTransport => ({ call: async () => ({ ok: true, balance_micros: micros }) }) as unknown as CreditsTransport;

function db(cap: number | null, mine: number, all: number) {
  return async (text: string) => {
    if (text.startsWith("CREATE TABLE")) return [];
    if (text.includes("FROM sticks_assignments")) return cap === undefined ? [] : [{ space_id: "s1", credit_cap: cap }];
    if (text.includes("GREATEST")) return [{ at: null }];
    if (text.includes("FROM sticks_credit_run_bots")) return [{ mine, all }];
    throw new Error(`unexpected query: ${text}`);
  };
}

describe("an assigned Stick's credit limit (Ray 2026-12-06)", () => {
  it("refuses at or over its share of the pool, never on an empty pool", () => {
    expect(overCap(0.2, 20, 50, 50)).toBe(true);
    expect(overCap(0.2, 19, 50, 50)).toBe(false);
    expect(overCap(0.2, 0, 0, 0)).toBe(false);
  });

  it("counts the pool as everything used this cycle plus the balance", async () => {
    expect(await creditCapReached(db(0.2, 300, 1000, ) as never, balance(500), "thandi")).toBe(true);
    expect(await creditCapReached(db(0.5, 300, 1000) as never, balance(500), "thandi")).toBe(false);
  });

  it("a Stick with no cap, or Pulsar not answering, is never blocked here", async () => {
    expect(await creditCapReached(db(null, 999, 1000) as never, balance(0), "thandi")).toBe(false);
    const down = { call: async () => { throw new Error("down"); } } as unknown as CreditsTransport;
    expect(await creditCapReached(db(0.1, 999, 1000) as never, down, "thandi")).toBe(false);
  });
});
