import { describe, expect, it } from "vitest";
import { parseScript, scriptForStick, taughtSoFar } from "./lesson-runs.js";

const script = parseScript([
  { starts_at_seconds: 0, text: "Intro" },
  { starts_at_seconds: 900, text: "Fractions" },
  { starts_at_seconds: 1800, text: "Decimals" },
]);

describe("live lesson runs", () => {
  it("gives only what was taught by the time a student writes", () => {
    expect(taughtSoFar(script, -5)).toEqual([]);
    expect(taughtSoFar(script, 899).map((p) => p.text)).toEqual(["Intro"]);
    expect(taughtSoFar(script, 900).map((p) => p.text)).toEqual(["Intro", "Fractions"]);
  });

  it("works it out from the run's start time", async () => {
    const started = new Date("2026-12-06T08:00:00Z");
    const query = async (sql: string, v: unknown[] = []) =>
      sql.startsWith("SELECT started_at") && v[0] === "host-1" ? [{ started_at: started, script: JSON.stringify(script) }] : [];
    const at15 = await scriptForStick(query, "host-1", new Date("2026-12-06T08:15:00Z"));
    expect(at15?.elapsedMinutes).toBe(15);
    expect(at15?.taught.map((p) => p.text)).toEqual(["Intro", "Fractions"]);
    expect(await scriptForStick(query, "other")).toBeUndefined();
  });

  it("refuses a bad script", () => {
    expect(() => parseScript([])).toThrow();
    expect(() => parseScript([{ starts_at_seconds: -1, text: "x" }])).toThrow();
    expect(() => parseScript([{ starts_at_seconds: 0, text: " " }])).toThrow();
  });
});
