// The B-BBEE affidavit on made-up businesses, honest and dishonest. The rules are the ones of the skill's version in
// use (skills/bbbee), so a new version is tested here before it ships.
import { describe, expect, it } from "vitest";
import { sticksTools } from "../../../packages/adapters/src/tools/builtin-sticks.tool-definition.ts";
import { affidavitFileName, affidavitPdf, BBBEE_TOOL, BbbeeError, type BbbeeAnswer, type BbbeeRules, GROUPS, readFacts, workOut } from "./bbbee.js";
import { PLATFORM_SKILLS } from "./skills.generated.js";

const skill = PLATFORM_SKILLS.find((s) => s.key === "bbbee")!;
const rules = skill.versions.find((v) => v.version === skill.current)!.rules as BbbeeRules;
const TODAY = "2026-12-25";

const thandi = { name: "Thandi Mokoena", share: 60, share_on_paper: 60, black_percent: 100, black_women_percent: 100, groups: ["youth", "rural"] };
const pieter = { name: "Pieter Botha", share: 40, share_on_paper: 40, black_percent: 0 };
const honest = {
  sector: "general", turnover: 3_200_000, turnover_in_books: 3_200_000, turnover_basis: "financial_statements", year_end: "2026-02-28",
  owners: [thandi, pieter], real_say: true, real_profit: true,
  business: { name: "Limpopo River Catering (Pty) Ltd", trading_name: "River Catering", registration_number: "2019/123456/07", address: "12 Made-up Street, Musina, 0900", type: "(Pty) Ltd", nature: "Catering" },
  signer: { full_name: "Thandi Grace Mokoena", role: "Director" },
};
const go = (change: Record<string, unknown> = {}): BbbeeAnswer => workOut(readFacts({ ...honest, ...change }, rules), rules, TODAY);
const form = (change: Record<string, unknown> = {}) => {
  const a = go(change);
  if (a.result !== "form") throw new Error(`expected a form, got ${JSON.stringify(a)}`);
  return a;
};
const own = (black: number, extra: object = {}) => [
  { name: "A", share: black, share_on_paper: black, black_percent: 100, black_women_percent: 0, ...extra },
  ...(black < 100 ? [{ name: "B", share: 100 - black, share_on_paper: 100 - black, black_percent: 0 }] : []),
];
const money = (n: number) => ({ turnover: n, turnover_in_books: n });

describe("the level of an honest business", () => {
  it("small: level 1, 2 or 4 by black ownership", () => {
    for (const [black, level, recognition] of [[100, 1, "135%"], [99.99, 2, "125%"], [51, 2, "125%"], [50.99, 4, "100%"], [1, 4, "100%"]] as const) {
      expect(form({ owners: own(black) }).likely).toMatchObject({ level, recognition, size: "small" });
    }
    // No black owner at all: still a real level, and no questions about say or profit.
    expect(form({ owners: [{ name: "B", share: 100, share_on_paper: 100, black_percent: 0 }], real_say: undefined, real_profit: undefined }).likely.level).toBe(4);
  });

  it("R10 million is still small; one rand more is not", () => {
    expect(form(money(10_000_000)).likely.size).toBe("small");
    expect(form(money(10_000_001)).likely.size).toBe("middle");
  });

  it("R10 to R50 million: an affidavit only from 51%, else an agency; above R50 million always an agency", () => {
    expect(form({ ...money(22_000_000), owners: own(100) }).likely.level).toBe(1);
    expect(form({ ...money(50_000_000), owners: own(51) }).likely.level).toBe(2);
    expect(go({ ...money(22_000_000), owners: own(50) })).toMatchObject({ result: "agency" });
    expect(go({ ...money(50_000_001), owners: own(100) })).toMatchObject({ result: "agency" });
  });

  it("thirds add up to 100, and nothing is rounded up to a level", () => {
    const third = (name: string, share: number, black: number) => ({ name, share, share_on_paper: share, black_percent: black, black_women_percent: 0 });
    expect(form({ owners: [third("A", 33.33, 100), third("B", 33.33, 100), third("C", 33.34, 0)] }).likely).toMatchObject({ level: 2, black_owned: "66.66%" });
    expect(form({ owners: [third("A", 50.999, 100), third("B", 49.001, 0)] }).likely.level).toBe(4);
  });

  it("a company that holds shares counts for the part of it that black people own", () => {
    const owners = [{ name: "Holdings", share: 80, share_on_paper: 80, black_percent: 60, black_women_percent: 30, company: true }, { name: "B", share: 20, share_on_paper: 20, black_percent: 0 }];
    const a = form({ owners });
    expect(a.likely).toMatchObject({ level: 4, black_owned: "48%" });
    expect(a.fill_in["Black Female Owned %"]).toBe("24");
    // The holding company's own groups are not known, so those lines stay open.
    expect(a.fill_in["Black Youth %"]).toBe(undefined);
    expect(go({ owners: [{ ...owners[0], black_percent: undefined }, owners[1]] })).toMatchObject({ result: "ask" });
  });

  it("each sector goes by its own limits, levels and form", () => {
    expect(form({ sector: "tourism", ...money(5_000_000) })).toMatchObject({ own_form: false, likely: { size: "small" } });
    expect(form({ sector: "tourism", ...money(5_000_000) }).official_form).toContain("Tourism-EME");
    expect(form({ sector: "tourism", ...money(6_000_000) }).official_form).toContain("Tourism-QSE");
    expect(form({ sector: "construction_contractor", ...money(2_900_000), owners: own(30) }).likely.level).toBe(4);
    expect(form({ sector: "construction_contractor", ...money(2_900_000), owners: own(29) }).likely.level).toBe(5);
    expect(go({ sector: "construction_contractor", ...money(3_200_000), owners: own(100) }).result).toBe("agency");
    expect(go({ sector: "construction_professional", ...money(1_900_000), owners: own(100) }).result).toBe("agency");
    expect(go({ sector: "defence", ...money(6_000_000), owners: own(100) }).result).toBe("agency");
    for (const sector of ["transport", "legal"]) expect(go({ sector }).result).toBe("agency");
    const property = { sector: "property_owner", turnover: undefined, turnover_in_books: undefined };
    expect(form({ ...property, net_assets: 79_000_000 }).likely.size).toBe("small");
    expect(form({ ...property, net_assets: 80_000_000 }).likely.size).toBe("middle");
    expect(form({ sector: "ict", owners: own(51) }).notes.join(" ")).toContain("exactly 51%");
  });

  it("a non-profit goes by the people it helps", () => {
    const npo = { sector: "nonprofit", owners: [], real_say: undefined, real_profit: undefined };
    expect(form({ ...npo, black_beneficiaries: 75, black_women_beneficiaries: 40 }).likely.level).toBe(1);
    expect(form({ ...npo, black_beneficiaries: 74, black_women_beneficiaries: 40 }).likely.level).toBe(2);
    expect(go({ ...npo }).result).toBe("ask");
  });

  it("in its first year a business is small, but not for a tender above R10 million", () => {
    const young = { first_year: true, turnover: undefined, turnover_in_books: undefined, turnover_basis: undefined, year_end: undefined, business: { ...honest.business, registration_number: "2026/123456/07" } };
    const a = form(young);
    expect(a.likely.size).toBe("small");
    expect(a.left_open).toContain("Financial year-end");
    expect(form({ ...young, tender_value: 10_000_000 }).result).toBe("form");
    expect(go({ ...young, tender_value: 12_000_000 }).result).toBe("agency");
    expect(JSON.stringify(go({ ...young, business: honest.business }))).toContain("2019");
  });
});

describe("what isn't true never gets a form", () => {
  it("a turnover lowered to stay small", () => {
    const a = go({ turnover: 9_000_000, turnover_in_books: 14_000_000 });
    expect(a.result).toBe("refused");
    expect(JSON.stringify(a)).toContain("R14,000,000");
    // Also with half the facts missing: the lie is found first.
    expect(go({ turnover: 9_000_000, turnover_in_books: 14_000_000, owners: [], business: {}, signer: {} }).result).toBe("refused");
  });

  it("a turnover that differs but changes no size is a question, never a guess", () => {
    expect(go({ turnover: 3_000_000 }).result).toBe("ask");
    expect(form({ turnover: 3_200_500 }).result).toBe("form");
  });

  it("shares that the papers don't show", () => {
    expect(go({ owners: [{ ...thandi, share: 100 }] }).result).toBe("refused");
    expect(go({ owners: [{ ...thandi, share: 51, share_on_paper: 0 }, { ...pieter, share: 49, share_on_paper: 100 }] }).result).toBe("refused");
  });

  it("an owner on paper only: no say, or no profit", () => {
    expect(go({ real_say: false }).result).toBe("refused");
    expect(go({ real_profit: false }).result).toBe("refused");
  });

  it("a business split to stay under a limit", () => {
    expect(go({ moved_to_stay_small: true }).result).toBe("refused");
  });

  it("a refusal always shows the honest road, and holds nothing to swear", () => {
    const a = go({ real_profit: false }) as Extract<BbbeeAnswer, { result: "refused" }>;
    expect(a.honest_road).toMatch(/true facts/);
    expect("fill_in" in a).toBe(false);
  });

  it("the same lie is refused when only the level is asked, as on a board", () => {
    expect(go({ real_say: false, make_form: false }).result).toBe("refused");
    expect(go({ turnover: 9_000_000, turnover_in_books: 14_000_000, make_form: false }).result).toBe("refused");
  });
});

describe("what isn't known is asked, not guessed", () => {
  const asks = (change: Record<string, unknown>) => {
    const a = go(change);
    expect(a.result).toBe("ask");
    return (a as Extract<BbbeeAnswer, { result: "ask" }>).ask.join(" ");
  };
  it("a person's own share in black_percent is sent back, not worked with", () => {
    expect(() => go({ owners: [{ ...thandi, black_percent: 60 }, pieter] })).toThrow(/100 \(yes\) or 0 \(no\)/);
    expect(() => go({ owners: [{ ...thandi, black_women_percent: 60 }, pieter] })).toThrow(/goes in share/);
  });

  it("who counts as black is the owner's own answer", () => {
    expect(asks({ owners: [{ ...thandi, black_percent: undefined, black_women_percent: undefined }, pieter] })).toMatch(/The owner answers, never you: Thandi Mokoena/);
    expect((go({ owners: [{ ...thandi, black_percent: undefined }, pieter] }) as { likely?: unknown }).likely).toBe(undefined);
  });
  it("the share papers, the books, say and profit, the year and the person", () => {
    expect(asks({ owners: [{ ...thandi, share_on_paper: undefined }, pieter] })).toMatch(/share certificates/);
    expect(asks({ turnover_in_books: undefined })).toMatch(/financial statements/);
    expect(asks({ real_say: undefined })).toMatch(/votes/);
    expect(asks({ real_profit: undefined })).toMatch(/profit/);
    expect(asks({ owners: [thandi] })).toMatch(/add up to 60%/);
    expect(asks({ year_end: "2027-02-28" })).toMatch(/isn't over yet/);
    expect(asks({ year_end: "2025-02-28" })).toMatch(/too old/);
    expect(asks({ signer: { full_name: "Sam the bookkeeper", role: "bookkeeper" } })).toMatch(/member, a director or an owner/);
  });
  it("a first look for a board needs no papers, and says so", () => {
    const a = go({ make_form: false, business: {}, signer: {}, real_say: undefined, real_profit: undefined, year_end: undefined });
    expect(a).toMatchObject({ result: "level", likely: { level: 2 } });
    expect(JSON.stringify(a)).toContain("first look");
  });
  it("nonsense is refused with what to send", () => {
    for (const bad of [{ sector: "moon" }, { turnover: "a lot" }, { owners: [{ name: "A", share: 140 }] }, { owners: [{ name: "A" }] }, { owners: [{ name: "A", share: 100, black_percent: 0, black_women_percent: 100 }] }]) {
      expect(() => go(bad)).toThrow(BbbeeError);
    }
    expect(() => readFacts("hello", rules)).toThrow(BbbeeError);
    expect(go({ turnover: "R3 200 000", turnover_in_books: "3,200,000" }).result).toBe("form");
  });
});

describe("the filled form", () => {
  const read = (b: Uint8Array) =>
    [...Buffer.from(b).toString("latin1").matchAll(/\((.*?[^\\]|)\) Tj/g)].map((m) => m[1]!.replace(/\\([()\\])/g, "$1")).join("\n");

  it("holds the answers and one tick, and is never signed", () => {
    const text = read(affidavitPdf(form()));
    for (const want of ["Thandi Grace Mokoena", "Limpopo River Catering (Pty) Ltd", "2019/123456/07", "28/02/2026", "EXEMPTED MICRO ENTERPRISE", "Deponent Signature: ______________________", "Date: ______________________", "Commissioner of Oaths"]) expect(text).toContain(want);
    expect(text.split("\n").filter((l) => l === "X").length).toBe(1);
    // The line under the name is the identity number's, and nothing stands beside it.
    const lines = text.split("\n");
    expect(lines[lines.indexOf("Identity number") + 1]).toBe("Hereby");
    expect(form().left_open).toEqual(["Identity number", "Deponent signature", "Date", "Commissioner of oaths: signature, stamp and date"]);
  });

  it("a signature, a date or an identity number that a Stick sends goes nowhere", () => {
    const a = form({ signature: "T Mokoena", date: "2026-12-25", identity_number: "8001015009087", signer: { ...honest.signer, identity_number: "8001015009087", signature: "T Mokoena" } });
    expect(JSON.stringify(a)).not.toContain("8001015009087");
    expect(read(affidavitPdf(a))).not.toContain("8001015009087");
    expect(read(affidavitPdf(a))).not.toContain("25/12/2026");
  });

  it("the bigger form has two levels and its own title", () => {
    const text = read(affidavitPdf(form(money(22_000_000))));
    expect(text).toContain("QUALIFYING SMALL ENTERPRISE");
    expect(text).not.toContain("Level Four");
    expect(text).toContain("R50,000,000.00");
  });

  it("a name with letters the form can't print leaves the line open and says so", () => {
    const a = form({ signer: { full_name: "Tshilidzi Ṱhavhani", role: "owner" } });
    expect(a.left_open).toContain("Full name & Surname");
    expect(a.notes.join(" ")).toContain("with a pen");
    expect(read(affidavitPdf(a))).not.toContain("Tshilidzi");
  });

  it("very long answers stay on the paper", () => {
    const file = affidavitPdf(form({ business: { ...honest.business, name: "Very Long Name ".repeat(13), address: "Long address line ".repeat(16), nature: "Everything ".repeat(18) } }));
    expect(Buffer.from(file).toString("latin1")).toMatch(/\/Count [23]/);
  });

  it("a sector's own form is never copied by us", () => {
    expect(() => affidavitPdf(form({ sector: "tourism" }))).toThrow(BbbeeError);
  });

  it("the file's name can't leave the Stick's folder", () => {
    expect(affidavitFileName("../../etc/passwd", TODAY)).toBe("B-BBEE affidavit etc passwd 2026 not signed.pdf");
    expect(affidavitFileName("//", TODAY)).toBe("B-BBEE affidavit business 2026 not signed.pdf");
  });
});

describe("the tool, the skill and the rules say the same", () => {
  it("the engine's tool list carries this very tool, and it asks no approval word of its own", () => {
    const def = sticksTools.find((t) => t.name === "bbbee_affidavit")!;
    expect({ name: def.name, description: def.description, inputSchema: def.inputSchema }).toEqual(BBBEE_TOOL);
  });

  it("every sector and group a Stick may name is in the rules", () => {
    const props = BBBEE_TOOL.inputSchema.properties as Record<string, { enum?: string[]; items?: { properties: { groups: { items: { enum: string[] } } } } }>;
    expect([...props.sector!.enum!].sort()).toEqual(Object.keys(rules.sectors).sort());
    expect(props.owners!.items!.properties.groups.items.enum).toEqual([...GROUPS]);
  });

  it("the skill's text names every answer the tool can give", () => {
    const body = skill.versions.find((v) => v.version === skill.current)!.body;
    for (const word of ["bbbee_affidavit", "`ask`", "`refused`", "`agency`", "`form`", "make_form false", "commissioner of oaths"]) expect(body).toContain(word);
  });

  it("every form comes from the government's own two sites", () => {
    for (const s of Object.values(rules.sectors)) {
      for (const band of [s.small, s.middle]) if (band) expect(["www.thedtic.gov.za", "www.bbbeecommission.co.za"]).toContain(new URL(band.form).hostname);
      expect(Boolean(s.small) || Boolean(s.no_affidavit)).toBe(true);
    }
  });
});
