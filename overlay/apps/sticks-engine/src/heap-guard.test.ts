import { describe, expect, it } from "vitest";
import { overCeiling } from "./heap-guard.js";

describe("heap guard", () => {
  it("trips at 85% of the heap limit and not before", () => {
    expect(overCeiling(84, 100)).toBe(false);
    expect(overCeiling(85, 100)).toBe(true);
    expect(overCeiling(1, 0)).toBe(false);
  });
});
