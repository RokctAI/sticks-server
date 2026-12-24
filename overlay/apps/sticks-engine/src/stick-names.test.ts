import { describe, expect, it } from "vitest";
import { pronounsOf } from "./home.js";
import { drawingOf, ensureStickGenders } from "./stick-genders.js";
import { genderIn, genderOfOurName, namedStick, ourNames, personName, pronouns } from "./stick-names.js";

describe("server-made Sticks get a person's name (Ray 2026-12-13)", () => {
  it("keeps the role on the first line and ends the description with the name's pronouns", () => {
    const s = namedStick("Reliability engineer", "Finds the cause of new errors", "Fix bugs.", "ZA", () => 0.1);
    expect(s.description).toBe(`Reliability engineer\nFinds the cause of new errors ${pronouns("man")}`);
    expect(s.instructions).toBe("Fix bugs.");
    expect(s.name).not.toBe("Reliability engineer");
  });
  it("falls back to South Africa's names for an unknown country", () => {
    expect(personName("XX", "woman", () => 0)).toBe(personName("ZA", "woman", () => 0));
  });
});

describe("a Stick's name and drawing match (Ray 2026-12-24)", () => {
  it("draws every name in the lists as its own gender", () => {
    for (const { country, gender, name } of ourNames()) {
      // The same name is never a man's in one list and a woman's in another.
      expect(genderOfOurName(name), name).toBe(gender);
      const list = ourNames().filter((n) => n.country === country && n.gender === gender);
      const at = (list.findIndex((n) => n.name === name) + 0.5) / list.length;
      const tosses = [gender === "man" ? 0 : 0.9, at];
      const made = namedStick("Lead", "Leads the team", "", country, () => tosses.shift()!);
      expect(made.name).toBe(name);
      expect(pronounsOf(made.description), name).toBe(gender === "man" ? "he" : "she");
      expect(drawingOf({ ...made, spawnKey: "sticks-hub-lead", parentBotId: null }), name).toBe("ok");
    }
  });

  const stick = (id: string, name: string, description: string, spawnKey: string | null = null, parentBotId: string | null = null) => ({ id, name, description, spawnKey, parentBotId });

  it("mends the Sticks we named, and leaves every other name to its owner", async () => {
    const rows = [
      stick("senior", "Ethan", "Senior chief of staff\nRuns the hub", "sticks-hub-senior-chief-of-staff"),
      stick("chief", "Naledi", "Onboarding\nSets up your business profile", "chief-of-staff:chief"),
      stick("hired", "Sipho", "Bookkeeper", null, "chief"),
      stick("renamed", "Mandy", "Lead\nLeads the hub's Sticks", "sticks-hub-lead"),
      stick("owners", "Ayanda", "Secretary"),
      stick("other", "Grace", "Sales (He/him)", null, "chief"),
      stick("fine", "Thabo", "Sales (He/him)", null, "chief"),
      stick("board", "Funding", "Advisory board", "sticks-board:s1:funding"),
      stick("host", "Host: Fractions", "Hosts one lesson run", "lesson-host:r1"),
    ];
    const query = async (text: string, p: unknown[] = []) => {
      if (text.startsWith("SELECT")) return rows.map((r) => ({ ...r }));
      const row = rows.find((r) => r.id === p[0] && r.name === p[2] && r.description === p[3]);
      if (row) row.description = p[1] as string;
      return row ? [{ id: row.id }] : [];
    };
    const names = rows.map((r) => r.name);
    expect(await ensureStickGenders(query as never)).toEqual({ mended: ["senior", "chief", "hired"], differ: ["other"], chance: ["renamed", "owners"] });
    expect(rows[0]!.description).toBe("Senior chief of staff\nRuns the hub (He/him)");
    expect(genderIn(rows[1]!.description)).toBe("woman");
    expect(rows[3]!.description).toBe("Lead\nLeads the hub's Sticks");
    expect(rows.map((r) => r.name)).toEqual(names);
    // A second pass finds nothing more to write.
    expect((await ensureStickGenders(query as never)).mended).toEqual([]);
  });
});
