import { describe, expect, it } from "vitest";
import { clearLowMarker, summariseOnceWhenLow } from "./credits-low.js";
import type { CreditsTransport } from "./pulsar-credits.js";

function db() {
  let marked = false;
  const query = async (sql: string) => {
    if (sql.startsWith("INSERT INTO sticks_credit_low")) {
      if (marked) return [];
      marked = true;
      return [{ id: 1 }];
    }
    if (sql.startsWith("DELETE FROM sticks_credit_low")) marked = false;
    return [];
  };
  return query;
}
const pulsar = (low: boolean | "down"): CreditsTransport => ({
  call: async () => {
    if (low === "down") throw new Error("socket closed");
    return { ok: true, low };
  },
});

describe("summary once per low event", () => {
  it("fires once while low, and again after the renewal clears the marker", async () => {
    const query = db();
    let runs = 0;
    const summarise = async () => void (runs += 1);
    expect(await summariseOnceWhenLow(pulsar(true), query, summarise)).toBe(true);
    expect(await summariseOnceWhenLow(pulsar(true), query, summarise)).toBe(false);
    await clearLowMarker(query);
    expect(await summariseOnceWhenLow(pulsar(true), query, summarise)).toBe(true);
    expect(runs).toBe(2);
  });

  it("does nothing when not low or when Pulsar does not answer", async () => {
    const query = db();
    let runs = 0;
    const summarise = async () => void (runs += 1);
    expect(await summariseOnceWhenLow(pulsar(false), query, summarise)).toBe(false);
    expect(await summariseOnceWhenLow(pulsar("down"), query, summarise)).toBe(false);
    expect(runs).toBe(0);
  });
});
