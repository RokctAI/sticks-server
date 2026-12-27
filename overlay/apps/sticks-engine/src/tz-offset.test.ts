import { expect, it } from "vitest";
import { tzOffsetFromEnv } from "./tz-offset.js";

it("the engine's fixed clock is UTC when unset, and a value that is no whole number of minutes is refused", () => {
  expect(tzOffsetFromEnv({})).toBe(0);
  expect(tzOffsetFromEnv({ STICKS_TZ_OFFSET_MINUTES: "120" })).toBe(120);
  expect(() => tzOffsetFromEnv({ STICKS_TZ_OFFSET_MINUTES: "1.5" })).toThrow("whole number");
});
