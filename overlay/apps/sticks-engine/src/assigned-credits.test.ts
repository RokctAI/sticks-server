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

import { assignedOverview, nearlyAll } from "./assigned-credits.js";

describe("the owner's Assigned Sticks view (Ray 2026-12-06)", () => {
  it("flags a Stick that did nearly all the work, not a small sample", () => {
    expect(nearlyAll(1, 11)).toBe(true);
    expect(nearlyAll(3, 7)).toBe(false);
    expect(nearlyAll(0, 5)).toBe(false);
  });

  it("puts the person's changes against their Stick's, with its share of credits", async () => {
    const query = async (text: string) => {
      if (text.startsWith("CREATE TABLE")) return [];
      if (text.includes("FROM sticks_assignments a")) return [{ bot_id: "musa", person: "sipho", person_name: "Sipho", kind: "pa", credit_cap: 0.2, pulsar_user: "stick-musa" }];
      if (text.includes("GREATEST")) return [{ at: null }];
      if (text.includes("GROUP BY b.bot_id")) return [{ bot_id: "musa", used: 190 }, { bot_id: "other", used: 810 }];
      throw new Error(`unexpected query: ${text}`);
    };
    const work = { call: async () => ({ ok: true, counts: { sipho: 2, "stick-musa": 23 } }) };
    const [row] = await assignedOverview(query as never, "s1", work);
    expect(row).toMatchObject({ person_work: 2, stick_work: 23, credits_share: 0.19, flag: true });
    expect(row!.stick_share).toBeCloseTo(0.92);
  });
});
