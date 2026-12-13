import { describe, expect, it } from "vitest";
import { namedStick, personName, pronouns } from "./stick-names.js";

describe("server-made Sticks get a person's name (Ray 2026-12-13)", () => {
  it("keeps the role as the description and writes pronouns that match the name's gender", () => {
    const s = namedStick("Reliability engineer", "Finds the cause of new errors", "Fix bugs.", "ZA", () => 0.1);
    expect(s.description).toBe("Reliability engineer\nFinds the cause of new errors");
    expect(s.instructions).toBe(`Fix bugs. ${pronouns("man")}`);
    expect(s.name).not.toBe("Reliability engineer");
  });
  it("falls back to South Africa's names for an unknown country", () => {
    expect(personName("XX", "woman", () => 0)).toBe(personName("ZA", "woman", () => 0));
  });
});
