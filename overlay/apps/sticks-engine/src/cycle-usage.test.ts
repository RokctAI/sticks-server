import { describe, expect, it, vi } from "vitest";

vi.mock("./pulsar-credits.js", () => ({ CREDIT_RENEWALS_TABLE_SQL: "CREATE renewals", CREDIT_RENEWALS_ORG_TABLE_SQL: "CREATE renewals_org" }));
const { cycleSince, cycleUsage, cycleView, startOfMonthUtc } = await import("./cycle-usage.js");

const now = new Date("2026-12-17T14:00:00Z");

describe("cycleSince", () => {
  it("starts at the 1st of the month (UTC) when no renewal is recorded, as for a hub administrator", () => {
    expect(cycleSince([], now).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(cycleSince([null, undefined], now).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(startOfMonthUtc(new Date("2027-01-01T00:30:00+02:00")).toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
  it("starts at the later renewal, even one from an earlier month", () => {
    expect(cycleSince(["2026-11-20T08:00:00Z", new Date("2026-12-05T09:00:00Z")], now).toISOString()).toBe("2026-12-05T09:00:00.000Z");
    expect(cycleSince(["2026-11-20T08:00:00Z"], now).toISOString()).toBe("2026-11-20T08:00:00.000Z");
  });
  it("ignores a renewal in the future", () => {
    expect(cycleSince(["2027-01-01T00:00:00Z"], now).toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("cycleView", () => {
  it("reads Postgres strings and empty sums as numbers", () => {
    expect(cycleView({ runs: "3", calls: "7", tokens: null, cost: "0.125" }, now)).toEqual({ since: now.toISOString(), runs: 3, modelCalls: 7, totalTokens: 0, costUsd: 0.125 });
    expect(cycleView(undefined, now)).toEqual({ since: now.toISOString(), runs: 0, modelCalls: 0, totalTokens: 0, costUsd: 0 });
  });
});

describe("cycleUsage", () => {
  it("counts the person's customer-funded rows from the tenant's renewal", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const query = async (text: string, args: unknown[]) => {
      calls.push([text, args]);
      if (text.includes("FROM sticks_credit_renewals WHERE")) return [{ cycle_at: null }];
      if (text.includes("FROM sticks_credit_renewals_org")) return [{ cycle_at: "2026-12-10T06:00:00Z" }];
      if (text.includes("FROM usage_records")) return [{ runs: 2, calls: 4, tokens: 900, cost: 0.31 }];
      return [];
    };
    const out = await cycleUsage(query as never, "user-1", "org-1", now);
    expect(out).toEqual({ since: "2026-12-10T06:00:00.000Z", runs: 2, modelCalls: 4, totalTokens: 900, costUsd: 0.31 });
    const usage = calls.find(([t]) => t.includes("FROM usage_records"))!;
    expect(usage[0]).toContain(`"fundingSource" = 'customer'`);
    expect(usage[1]).toEqual(["user-1", "2026-12-10T06:00:00.000Z"]);
  });
});
