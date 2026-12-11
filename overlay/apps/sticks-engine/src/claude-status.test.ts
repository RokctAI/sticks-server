import { describe, expect, it } from "vitest";
import { isOutage, nextStatus } from "./claude-status.js";

describe("backup mode", () => {
  it("switches on after two failures and off after one success", () => {
    let s = { down: false, fails: 0 };
    s = nextStatus(s, false);
    expect(s.down).toBe(false);
    s = nextStatus(s, false);
    expect(s.down).toBe(true);
    s = nextStatus(s, true);
    expect(s).toEqual({ down: false, fails: 0 });
  });
  it("counts only provider outages", () => {
    expect(isOutage(529)).toBe(true);
    expect(isOutage(503)).toBe(true);
    expect(isOutage(undefined)).toBe(true);
    expect(isOutage(401)).toBe(false);
    expect(isOutage(200)).toBe(false);
  });
});
