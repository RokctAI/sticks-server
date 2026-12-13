import { describe, expect, it } from "vitest";
import { LimitsError, limitsPrompt, parseLimits, withinLimit, shareLimits } from "./approval-limits.js";

describe("approval limits (Ray 2026-12-11)", () => {
  it("keeps known kinds with whole amounts and drops zeros", () => {
    expect(parseLimits({ buy: 5000, discount: "10", refund: 0 })).toEqual({ buy: 5000, discount: 10 });
  });

  it("refuses unknown kinds, negatives, fractions and percents over 100", () => {
    expect(() => parseLimits({ teleport: 1 })).toThrow(LimitsError);
    expect(() => parseLimits({ buy: -1 })).toThrow(LimitsError);
    expect(() => parseLimits({ buy: 1.5 })).toThrow(LimitsError);
    expect(() => parseLimits({ discount: 101 })).toThrow(LimitsError);
    expect(() => parseLimits([])).toThrow(LimitsError);
  });

  it("goes ahead only inside a set limit", () => {
    const l = { buy: 5000 };
    expect(withinLimit(l, "buy", 5000)).toBe(true);
    expect(withinLimit(l, "buy", 5001)).toBe(false);
    expect(withinLimit(l, "refund", 1)).toBe(false);
    // A refund always asks the owner, even with a refund limit set (refund-asks.ts).
    expect(withinLimit({ refund: 100000 }, "refund", 1)).toBe(false);
    expect(withinLimit(l, "buy", Number.NaN)).toBe(false);
  });

  it("tells the Stick each limit, and that tenders and deletes always ask", () => {
    const p = limitsPrompt({ buy: 5000, discount: 10 });
    expect(p).toContain("go ahead up to R5");
    expect(p).toContain("up to 10%");
    expect(p).toContain("Refund a customer: always ask");
    expect(limitsPrompt({ refund: 500 })).toContain("Refund a customer: always ask");
    expect(p).toContain("Tenders and anything that deletes data: always ask");
  });
});

describe("shareLimits", () => {
  it("writes the limits note into each working Stick's memory", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const query = async (sql: string, params: unknown[]) => {
      calls.push([sql, params]);
      return sql.startsWith("SELECT id") ? [{ id: "b1", userId: "u1" }, { id: "b2", userId: "u1" }] : [];
    };
    const n = await shareLimits(query as never, "s1", { buy: 5000 });
    expect(n).toBe(2);
    const writes = calls.filter(([sql]) => sql.includes("memory_documents"));
    expect(writes.map(([, p]) => p[3])).toEqual(["b1", "b2"]);
    expect(String(writes[0]?.[1][5])).toContain("go ahead up to R5");
  });
});
