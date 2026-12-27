import { describe, expect, it } from "vitest";
import { BOARD_KNOWLEDGE, type BoardRules, seatKnowledge } from "./board-knowledge.js";
import { type BoardKind, SEATS } from "./boards.js";
import { type Locale, UNKNOWN_LOCALE } from "./company-locale.js";
import { ROLE_PACKS } from "./role-packs.generated.js";
import { PLATFORM_SKILLS } from "./skills.generated.js";

const skill = PLATFORM_SKILLS.find((s) => s.key === BOARD_KNOWLEDGE)!;
const rules = skill.versions.find((v) => v.version === skill.current)!.rules as BoardRules;
const ZA: Locale = { country: "ZA", countryName: "South Africa", currency: "ZAR", timeZone: "Africa/Johannesburg" };
const KE: Locale = { country: null, countryName: "Kenya", currency: "KES", timeZone: null };
const seats = (["advisory", "directors"] as BoardKind[]).flatMap((b) => SEATS[b].filter((s) => !s.proxyOf).map((s) => [b, s.key] as const));
const SOUTH_AFRICAN = /SARS|CIPC|B-BBEE|POPIA|SEDFA|NYDA|NHBRC|Information Regulator|dividends tax|bargaining council|10\.25%|\brand\b|\bPAYE\b|\bR\d/i;

describe("every board member knows its seat (Ray 2026-12-25)", () => {
  it("every seat that isn't a proxy has knowledge, and there is none for a seat that doesn't exist", () => {
    expect(seats).toHaveLength(7);
    for (const [b, s] of seats) expect(seatKnowledge(rules, b, s, ZA).length, `${b}.${s}`).toBeGreaterThan(600);
    expect(Object.keys(rules.seats).sort()).toEqual(seats.map(([b, s]) => `${b}.${s}`).sort());
    expect(seatKnowledge(rules, "advisory", "market", ZA)).toBe("");
  });

  it("stays short: it costs credits at every turn of a sitting", () => {
    for (const [b, s] of seats) expect(seatKnowledge(rules, b, s, ZA).length, `${b}.${s}`).toBeLessThan(5500);
  });

  it("a company elsewhere, or whose country isn't known, never gets South African rules", () => {
    for (const [b, s] of seats) {
      const own = rules.seats[`${b}.${s}`]!;
      expect([...rules.every_seat, ...own.general].join("\n"), `${b}.${s}`).not.toMatch(SOUTH_AFRICAN);
      for (const locale of [KE, UNKNOWN_LOCALE]) {
        const text = seatKnowledge(rules, b, s, locale);
        expect(text).not.toContain("Rules here:");
        expect(text).not.toContain("skill_read");
      }
    }
    expect(seatKnowledge(rules, "directors", "risk", KE)).toContain("no ready-made rule set for Kenya");
  });

  it("the finance seat has the tax calendar that the bookkeepers have", () => {
    expect(seatKnowledge(rules, "directors", "finance", ZA)).toContain(ROLE_PACKS["Accounts Manager"]!.countries.ZA);
  });

  it("sends a member only to a skill that this engine has", () => {
    const text = (skills: Array<{ key: string; name: string }>) => seatKnowledge(rules, "directors", "risk", ZA, skills);
    expect(text([])).not.toContain("skill_read");
    const both = text([{ key: "board-knowledge", name: "Company law" }, { key: "labour-law", name: "Staff law" }]);
    expect(both).toContain("Read the Company law skill (skill_read)");
    expect(both).toContain("Read the Staff law skill (skill_read) before you speak when staff are hired");
    expect(seatKnowledge(rules, "directors", "chair", ZA)).toContain(`Read the ${skill.name} skill`);
  });

  it("the Funding seat keeps selling shares for an owner who wants investors (Ray 2026-12-24)", () => {
    expect(seatKnowledge(rules, "advisory", "funding", ZA)).toContain("only when the owner has said that investors are welcome");
  });
});
