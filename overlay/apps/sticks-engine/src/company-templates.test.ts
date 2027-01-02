import { describe, expect, it } from "vitest";
import { MAX_INSTRUCTIONS } from "./first-boot.js";
import { ROLE_PACKS } from "./role-packs.generated.js";
import { COMPANY_TEMPLATES } from "./company-templates.generated.js";
import { applyCompanyBlock, applyCompanyTemplate, COMPANY_END, COMPANY_START, companyBlock, companyTemplateList, findCompanyTemplate } from "./company-templates.js";

describe("company templates", () => {
  it("ship the agreed six and the one to start from, each led by a chief of staff", () => {
    expect(COMPANY_TEMPLATES.map((t) => t.id).sort()).toEqual(
      ["blog", "influencer", "marketing-agency", "newsletter", "online-shop", "software-studio", "tender-consultancy"],
    );
    for (const t of COMPANY_TEMPLATES) {
      expect(t.team[0]).toMatchObject({ title: "Chief of staff", reportsTo: "owner" });
      // The team of one to start from is there at once; its chief makes HR at the first hire.
      if (!t.ready) expect(t.team.some((r) => r.title === "HR" && r.reportsTo.toLowerCase() === "chief of staff")).toBe(true);
    }
  });

  it("use only roles that have a training pack", () => {
    for (const t of COMPANY_TEMPLATES) for (const r of t.team) expect(ROLE_PACKS[r.role], `${t.id}: ${r.role}`).toBeDefined();
  });

  it("never brand a Stick as a bot or price per Stick", () => {
    for (const t of COMPANY_TEMPLATES) {
      const text = JSON.stringify(t) + companyBlock(t);
      expect(text).not.toMatch(/\bbot\b|by ROKCT/i);
      expect(companyBlock(t).length).toBeLessThan(MAX_INSTRUCTIONS / 2);
    }
  });

  it("lists without team detail", () => {
    expect(companyTemplateList()[0]).toHaveProperty("roles");
    expect(findCompanyTemplate("nope")).toBeUndefined();
  });

  it("replaces an existing block instead of adding a second", () => {
    const a = companyBlock(findCompanyTemplate("newsletter")!);
    const b = companyBlock(findCompanyTemplate("influencer")!);
    const once = applyCompanyBlock("Base.", a);
    const twice = applyCompanyBlock(once, b);
    expect(twice.split(COMPANY_START).length).toBe(2);
    expect(twice).toContain("Influencer business");
    expect(twice).not.toContain("Newsletter business");
    expect(twice.indexOf(COMPANY_END)).toBeGreaterThan(0);
  });

  it("writes into the chief of staff only if unchanged since read", async () => {
    const calls: string[] = [];
    const query = async (sql: string) => {
      calls.push(sql);
      return sql.startsWith("SELECT") ? [{ instructions: "Base." }] : [{ id: "s1" }];
    };
    expect(await applyCompanyTemplate(query as never, "s1", "online-shop")).toBe("applied");
    expect(calls[1]).toContain("AND instructions = $3");
    expect(await applyCompanyTemplate(query as never, "s1", "delivery")).toBe("unknown_template");
  });
});
