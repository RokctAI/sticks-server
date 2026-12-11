import { describe, expect, it } from "vitest";
import { bugsToFile, fingerprint } from "./builder-bugs.js";

describe("hub reliability engineer Stick (Ray 2026-12-09)", () => {
  it("groups repeats of one error, ignoring ids and numbers", () => {
    const a = { source: "error_log" as const, method: "api.sticks.chat", error: "Traceback\nKeyError: 'abc123'" };
    const b = { source: "error_log" as const, method: "api.sticks.chat", error: "Traceback\nKeyError: 'zzz999'" };
    expect(fingerprint(a)).toBe(fingerprint(b));
    const bugs = bugsToFile([a, b], new Set());
    expect(bugs).toHaveLength(1);
    expect(bugs[0]).toMatchObject({ type: "Bug", status: "Bugs", feature: "Error in api.sticks.chat" });
    expect(bugs[0]?.explanation).toContain("seen 2 time(s)");
  });

  it("files each problem once and covers status and thumbs-downs", () => {
    const down = { source: "status" as const, service: "engine", state: "down" as const };
    const td = { source: "thumbs_down" as const, reason: "bad translation" };
    expect(bugsToFile([down, td], new Set([fingerprint(down)])).map((b) => b.feature)).toEqual(["Thumbs-down: bad translation"]);
  });
});
