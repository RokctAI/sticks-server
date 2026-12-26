import { describe, expect, it } from "vitest";
import { isJob, nameNewStick } from "./hire-names.js";
import { pronounsOf } from "./home.js";
import { ensureMarketWatch } from "./market-watch.js";
import { FEW_NAMES, NAMES_ROUNDS, namesIn, namesKeeper, namesQuestion } from "./names-stick.js";
import { ensureOwnerPa } from "./owner-pa.js";
import { PRESET_TEAMS } from "./preset-team-list.js";
import { ensurePresetTeam } from "./preset-teams.js";
import { drawingOf, ensureStickGenders } from "./stick-genders.js";
import { describedAs, type Gender, genderIn, namedStick, ourNames, personName, pronouns, withoutPronouns } from "./stick-names.js";
import { withName } from "./two-ethans.js";

/** No database: the names the list starts with. */
const none = async () => [];

describe("server-made Sticks get a person's name (Ray 2026-12-13)", () => {
  it("keeps the role on the first line and ends the description with the Stick's pronouns", async () => {
    const s = await namedStick(none, "u", "Reliability engineer", "Finds the cause of new errors", "Fix bugs.", "ZA", () => 0.1);
    expect(s.description).toBe(`Reliability engineer\nFinds the cause of new errors ${pronouns("man")}`);
    expect(s.instructions).toBe("Fix bugs.");
    expect(ourNames().filter((n) => n.gender === "man").map((n) => n.name)).toContain(s.name);
  });
  it("falls back to South Africa's names for an unknown country", () => {
    expect(personName("XX", "woman", () => 0)).toBe(personName("ZA", "woman", () => 0));
  });
});

describe("a business's Sticks get names of its own country (agent queue item 950)", () => {
  /** What a new Stick's name is asked for with, in a business whose country reads as `country`. */
  const countriesAsked = async (country: string | null | Error, make: (query: never) => Promise<unknown>) => {
    const asked = new Set<unknown>();
    const query = async (text: string, p: unknown[] = []) => {
      if (text.includes("FROM sticks_locale")) {
        expect(p).toEqual(["s1"]);
        if (country instanceof Error) throw country;
        return country ? [{ country }] : [];
      }
      if (text.startsWith("UPDATE sticks_names")) {
        asked.add(p[1]);
        return [{ name: "Noah" }];
      }
      return [];
    };
    await make(query as never);
    return [...asked];
  };
  const tenant = Object.keys(PRESET_TEAMS)[0]!;
  const ways: Record<string, (query: never) => Promise<unknown>> = {
    "one that another Stick hires": (q) => nameNewStick(q, { name: "HR", description: "HR", userId: "u1", spaceId: "s1", ownersName: false }),
    "the owner's PA": (q) => ensureOwnerPa(q, "s1", "u1"),
    "Market watch": (q) => ensureMarketWatch(q, { id: "lead", spaceId: "s1", userId: "u1" } as never),
    "a planned team": (q) => ensurePresetTeam(q, { tenant, spaceId: "s1" }, { id: "chief", userId: "u1" }),
  };
  for (const [who, make] of Object.entries(ways)) {
    it(who, async () => {
      expect(await countriesAsked("US", make)).toEqual(["US"]);
      expect(await countriesAsked("ZA", make)).toEqual(["ZA"]);
      expect(await countriesAsked(null, make)).toEqual(["ZA"]);
      expect(await countriesAsked(new Error("no database"), make)).toEqual(["ZA"]);
    });
  }
});

describe("a Stick is a man or a woman, never both (Ray 2026-12-24)", () => {
  it("whatever its name fits and whatever stood in its description", () => {
    const fits: Array<Gender[] | undefined> = [["man"], ["woman"], ["man", "woman"], undefined];
    for (const before of ["Sales", "Sales (He/him) (She/her)", "Sales (he/him or she/her)", "Sales\nSells. They are he/him, she/her"]) {
      for (const genders of fits) {
        for (const toss of [0, 0.99]) {
          const found = drawingOf({ name: "Mpho", description: before, spawnKey: null, parentBotId: "chief" }, genders, () => toss);
          if (found.is === "chance") {
            // Without a gender the app draws a man or a woman; it is only left so where the owner may have named it.
            expect([before, genders]).toEqual(["Sales", undefined]);
            continue;
          }
          expect(found.is).toBe("mend");
          const after = describedAs(before, (found as { as: Gender }).as);
          expect(["he", "she"]).toContain(pronounsOf(after));
          expect(after.match(/he\s*\/\s*him|she\s*\/\s*her/gi)).toHaveLength(1);
          if (genders?.length === 1) expect(genderIn(after)).toBe(genders[0]);
        }
      }
    }
  });
  it("takes pronouns out and leaves the rest", () => {
    expect(withoutPronouns("Bookkeeper (She/her)\nKeeps the books")).toBe("Bookkeeper\nKeeps the books");
    expect(withoutPronouns("Shelves and hers")).toBe("Shelves and hers");
  });

  const stick = (id: string, name: string, description: string, spawnKey: string | null = null, parentBotId: string | null = null) => ({ id, name, description, spawnKey, parentBotId });

  it("mends the Sticks we named, and leaves every other name to its owner", async () => {
    const rows = [
      stick("senior", "Ethan", "Senior chief of staff\nRuns the hub", "sticks-hub-senior-chief-of-staff"),
      stick("chief", "Naledi", "Onboarding\nSets up your business profile", "chief-of-staff:chief"),
      stick("hired", "Sipho", "Bookkeeper", null, "chief"),
      stick("both", "Mpho", "Bookkeeper", null, "chief"),
      stick("two", "Mandy", "Sales (He/him) (She/her)"),
      stick("renamed", "Mandy", "Lead\nLeads the hub's Sticks", "sticks-hub-lead"),
      stick("owners", "Ayanda", "Secretary"),
      stick("other", "Grace", "Sales (He/him)", null, "chief"),
      stick("mpho", "Mpho", "Sales (He/him)", null, "chief"),
      stick("fine", "Thabo", "Sales (He/him)", null, "chief"),
      stick("board", "Funding", "Advisory board", "sticks-board:s1:funding"),
      stick("host", "Host: Fractions", "Hosts one lesson run", "lesson-host:r1"),
    ];
    const list = [...ourNames().map((n) => ({ key: n.name.toLowerCase(), man: n.gender === "man", woman: n.gender === "woman" })).filter((n) => n.key !== "mpho"), { key: "mpho", man: true, woman: true }];
    const query = async (text: string, p: unknown[] = []) => {
      if (text.startsWith("SELECT key")) return list;
      if (text.startsWith("SELECT")) return rows.map((r) => ({ ...r }));
      const row = text.startsWith("UPDATE bots") && rows.find((r) => r.id === p[0] && r.name === p[2] && r.description === p[3]);
      if (row) row.description = p[1] as string;
      return row ? [{ id: row.id }] : [];
    };
    const names = rows.map((r) => r.name);
    expect(await ensureStickGenders(query as never)).toEqual({ mended: ["senior", "chief", "hired", "both", "two"], differ: ["other"], chance: ["renamed", "owners"] });
    expect(rows[0]!.description).toBe("Senior chief of staff\nRuns the hub (He/him)");
    expect(genderIn(rows[1]!.description)).toBe("woman");
    for (const r of [rows[3]!, rows[4]!]) expect(genderIn(r.description)).toBeDefined();
    expect(rows[5]!.description).toBe("Lead\nLeads the hub's Sticks");
    expect(rows.map((r) => r.name)).toEqual(names);
    // A second pass finds nothing more to write.
    expect((await ensureStickGenders(query as never)).mended).toEqual([]);
  });
});

describe("the Names Stick (Ray 2026-12-24)", () => {
  it("gives a name with one gender: a line with both, no gender or more words is dropped", () => {
    expect(namesIn("Sure! Here they are:\n1. Sibusiso, man\n- nomvula, Woman\nMpho, both\nLerato, man or woman\nKagiso\nAnna Marie, woman\nJo, man\nZo\u00eb, woman\nBongi; man.")).toEqual([
      { name: "Sibusiso", gender: "man" },
      { name: "Nomvula", gender: "woman" },
      { name: "Bongi", gender: "man" },
    ]);
  });
  it("drops a name that one answer gives for both, rude words and words that aren't a person's name", () => {
    expect(namesIn("Mpho, man\nMpho, woman\nMpho, man\nKak, man\nVoetsek, man\nAdmin, woman\nThandi, woman\nThandi, woman")).toEqual([{ name: "Thandi", gender: "woman" }]);
  });
  it("is asked for one gender on each line, and never told which names there are", () => {
    const q = namesQuestion("ZA", "Tshivenda", "A to E");
    expect(q).toContain("never both");
    for (const { name } of ourNames()) expect(q).not.toMatch(new RegExp(`\\b${name}\\b`));
  });

  /** A list in memory with this many free names for each. */
  const keeper = (free: number, answer: () => string) => {
    const seen = { asked: 0, logs: [] as string[] };
    const query = async (text: string, p: unknown[] = []) => {
      if (text.startsWith("SELECT count")) return [{ man: p[0] === "ZA" ? free : 99, woman: 99 }];
      return [];
    };
    const look = namesKeeper(query as never, async () => ((seen.asked += 1), answer()), (msg) => seen.logs.push(msg));
    return { seen, look };
  };
  it("isn't made while there are names enough", async () => {
    const k = keeper(FEW_NAMES, () => "Thandi, woman");
    await k.look();
    expect(k.seen).toEqual({ asked: 0, logs: [] });
  });
  it("asks a few times at most, and rests an hour when that didn't fill the list", async () => {
    const k = keeper(FEW_NAMES - 1, () => "I can't help with that.");
    const at = new Date("2026-12-25T10:00:00Z");
    await k.look(at);
    await k.look(new Date(at.getTime() + 15 * 60_000));
    expect(k.seen.asked).toBe(NAMES_ROUNDS);
    await k.look(new Date(at.getTime() + 61 * 60_000));
    expect(k.seen.asked).toBe(2 * NAMES_ROUNDS);
  });
  it("a failure is written down, stops nothing and rests too", async () => {
    const k = keeper(0, () => {
      throw new Error("gateway 529");
    });
    await k.look();
    await k.look();
    expect(k.seen).toEqual({ asked: 1, logs: ["names stick failed"] });
  });
});

describe("a Stick made by another Stick", () => {
  it("isn't called by its job", () => {
    expect(isJob("HR", "HR\nHires for the team")).toBe(true);
    expect(isJob("Bookkeeper Stick", "Bookkeeper")).toBe(true);
    expect(isJob("Thandi", "Bookkeeper\nThandi keeps the books")).toBe(false);
    expect(isJob("Thandi", "Thandi, bookkeeper")).toBe(false);
  });
  it("a new name takes the old one's place as a whole word only", () => {
    expect(withName("You are Ethan. Ethan's list, not Ethanol.", "Ethan", "Lwazi")).toBe("You are Lwazi. Lwazi's list, not Ethanol.");
  });
});
