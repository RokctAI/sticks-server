import { describe, expect, it } from "vitest";
import { oldLessonRuns, parseScript, scriptForStick, taughtSoFar } from "./lesson-runs.js";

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

  it("a run is old once no lesson could still be going, and never while its script goes on", async () => {
    const run = (id: string, startedAt: string, parts: unknown) => ({ space_id: "school", run_id: id, host_space_id: `space-${id}`, started_at: startedAt, script: parts });
    const all = [
      run("short", "2026-12-06T08:00:00Z", script),
      run("long", "2026-12-06T08:00:00Z", JSON.stringify([...script, { startsAtSeconds: 5 * 3600, text: "Much later" }])),
    ];
    const at = async (time: string) => {
      const query = async (sql: string, v: unknown[] = []) => (sql.startsWith("SELECT space_id") ? all.filter((r) => new Date(r.started_at) < (v[0] as Date)) : []);
      return (await oldLessonRuns(query, new Date(time))).map((r) => r.runId);
    };
    expect(await at("2026-12-06T12:00:00Z")).toEqual([]);
    expect(await at("2026-12-06T12:00:01Z")).toEqual(["short"]);
    expect(await at("2026-12-06T14:00:00Z")).toEqual(["short"]);
    expect(await at("2026-12-06T14:00:01Z")).toEqual(["short", "long"]);
  });

  it("refuses a bad script", () => {
    expect(() => parseScript([])).toThrow();
    expect(() => parseScript([{ starts_at_seconds: -1, text: "x" }])).toThrow();
    expect(() => parseScript([{ starts_at_seconds: 0, text: " " }])).toThrow();
  });
});
