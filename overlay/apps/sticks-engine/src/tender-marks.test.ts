// The marks on a bid (Ray 2026-12-28): proven by a paper or not, the buyer's points with the Stick's guess, and the
// business's references and people.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { asksFor, pointsIn, provenBy, scoreOf, toldRows, twoWaysOfPoints, wrote } from "./tender-marks.js";
import type { CheckItem, HeldPaper } from "./tender-pack.js";
import { acme, bidDocument, ITEMS, RULES, SLUG, URL_BID, world } from "./tender-pack.fixture.js";

const paper = (label: string, more: Partial<HeldPaper> = {}): HeldPaper => ({ key: label, label, held: true, ...more });
const item = (more: Partial<CheckItem>): CheckItem => ({ need: "Experience", must: true, kind: "score", file: "1", page: 1, words: "", ...more });

describe("marks", () => {
  it("a fact is proven by the paper it stands in, whatever way it is written there", () => {
    const facts = { name: "Mopani Network Services (Pty) Ltd", registration_number: "2019/123456/07", vat_number: "4123456789", csd_number: "MAAA0123456", street_address: "12 Irwin Street, Musina, 0900", telephone: "015 534 1234" };
    const csd = { paper: paper("CSD registration"), text: "Supplier number MAAA 0123456\nLegal name MOPANI NETWORK SERVICES\nRegistration 2019 / 123456 / 07\nAddress: Irwin Street 12, 0900 Musina" };
    const tax = { paper: paper("Tax clearance", { expired: true }), text: "Mopani Network Services, VAT 4123 456 789" };
    expect(provenBy(facts, [tax, csd])).toEqual({ name: "CSD registration", registration_number: "CSD registration", vat_number: "Tax clearance, which is out of date", csd_number: "CSD registration", street_address: "CSD registration" });
    expect(provenBy(facts, [])).toEqual({ name: "", registration_number: "", vat_number: "", csd_number: "", street_address: "" });
    expect(provenBy({ ...facts, registration_number: "2019/123457/07" }, [csd]).registration_number).toBe("");
  });

  it("points count only when the document's own words hold them", () => {
    expect(pointsIn(35, "Relevant experience of the bidder 35")).toBe(35);
    expect(pointsIn("70", "a minimum of 70% to be considered")).toBe(70);
    expect(pointsIn(12.5, "Method statement (12,5 points)")).toBe(12.5);
    for (const bad of [35, 0, -5, "many", undefined, 5000]) expect(pointsIn(bad, "Relevant experience 3.5 and 350 and 5000")).toBeUndefined();
  });

  it("adds the points up, and says below the minimum only when every line has a guess", () => {
    const lines = [item({ points: 40, expect: 20, why: "two jobs" }), item({ need: "Staff", points: 60, expect: 30 }), item({ kind: "minimum", need: "Lowest", points: 70 })];
    expect(scoreOf(lines)).toMatchObject({ points: 100, expect: 50, guessed: 2, minimums: [{ needs: "70", below: true }] });
    expect(scoreOf([lines[0]!, item({ need: "Staff", points: 60 }), lines[2]!])).toMatchObject({ expect: 20, guessed: 1, minimums: [{ below: false }] });
    expect(scoreOf([lines[2]!])).toBeUndefined();
  });

  it("a buyer that sets a lowest score for each part puts a bid out on one of them, and a percentage is worked out", () => {
    // VCW: two parts, each with its own 75%. Together this bid has 78 of 100, and it is out all the same.
    const vcw = [
      item({ need: "Team", part: "Capacity", points: 60, expect: 57 }), item({ need: "Fleet", part: "Resources", points: 40, expect: 21 }),
      item({ kind: "minimum", need: "a", part: "Capacity", points: 75, words: "at least 75% for capacity" }), item({ kind: "minimum", need: "b", part: "resources", points: 75, words: "at least 75 % for resources" }),
    ];
    expect(scoreOf(vcw)!.minimums).toEqual([{ part: "Capacity", needs: "75%", points: 45, expect: 57, below: false }, { part: "resources", needs: "75%", points: 30, expect: 21, below: true }]);
    // 70% of 50 points is 35, not 70.
    expect(scoreOf([item({ points: 50, expect: 40 }), item({ kind: "minimum", need: "m", points: 70, words: "a minimum of 70 per cent" })])!.minimums).toEqual([{ needs: "70%", points: 35, expect: 40, below: false }]);
  });

  it("names every way of claiming points when a buyer's documents hold more than one, and stays still for one", () => {
    const doc = (id: string, ...pages: string[]) => ({ id, title: id, source: { url: "" }, pages: pages.length, texts: new Map(pages.map((p, i) => [i + 1, p])), scanned: [], forms: [] });
    const goals = doc("1", "Closing", "MBD 6.1: the specific goals and the points claimed");
    expect(twoWaysOfPoints([goals, doc("2", "Local content, SABS mark, SATS 1286")])).toBeUndefined();
    expect(twoWaysOfPoints([goals, doc("2", "x", "HDI equity ownership: ___% = ___ points out of 20"), doc("3", "Local Government Ordinance, 1939 (Ordinance 17 of 1939)")])).toEqual([
      { what: "specific goals", file: "1", page: 2 }, { what: "an older form for ownership", file: "2", page: 2 }, { what: "a certificate under the ordinance of 1939", file: "3", page: 1 },
    ]);
  });

  it("references and people hold only what the owner wrote", () => {
    const heard = ["We did the fibre for Vhembe District in 2024, R1.2 million, call Thandi on 015 960 2000", "Sipho runs the site, 9 years"];
    const got = toldRows([{ client: "Vhembe District", work: "fibre", year: 2024, worth: "R1.2 million", contact: "Thandi 015 960 2000" }, { client: "Eskom", work: "substation" }, "x"], ["client", "work", "year", "worth", "contact"], heard)!;
    expect(got.rows).toEqual([{ client: "Vhembe District", work: "fibre", year: "2024", worth: "R1.2 million", contact: "Thandi 015 960 2000" }]);
    expect(got.dropped).toEqual(["client: Eskom", "work: substation"]);
    expect(toldRows(undefined, ["name"], heard)).toBeUndefined();
    expect([wrote("Sipho", heard), wrote("Sipho Mbeki", heard), wrote("", heard)]).toEqual([true, false, false]);
  });

  it("knows when a buyer asks for earlier jobs or for the team", () => {
    expect(asksFor([item({ need: "Three reference letters", kind: "paper" })])).toEqual({ references: true, people: false });
    expect(asksFor([item({ need: "Key staff", kind: "paper", words: "Attach the CV of the project manager" })])).toEqual({ references: false, people: true });
    expect(asksFor([item({ need: "Bid reference number", kind: "rule", words: "Quote the reference number" })]).people).toBe(false);
  });
});

const POPPLER = spawnSync("pdftotext", ["-v"]).status !== null;
const coverOf = (pdf: Uint8Array) => spawnSync("pdftotext", ["-", "-"], { input: pdf }).stdout.toString("utf8").replace(/\s+/g, " ");
const POINTS = ["Functionality: relevant experience of the bidder counts 40 points.", "Functionality: key staff count 60 points.", "Bidders must score at least 70 points for functionality, or they are not looked at further."];
const scored = [
  { need: "Experience", kind: "score", file: "1", page: 1, words: POINTS[0], points: 40, expect: 20, why: "one job known" },
  { need: "Key staff", kind: "score", file: "1", page: 1, words: POINTS[1], points: 60, expect: 30, why: "one person known" },
  { need: "Lowest score", kind: "minimum", file: "1", page: 1, words: POINTS[2], points: 70 },
];

describe.skipIf(!POPPLER)("the marks in the pack", () => {
  const bid = () => world({ [URL_BID]: bidDocument([...RULES, ...POINTS]) });

  it("shows which paper proves a fact, the points with the guess, and asks once for references and people", async () => {
    const w = bid();
    expect((await w.tools.checklist(acme, { slug: SLUG, items: ITEMS })).body.points).toContain("kind score");
    const { body: list } = await w.tools.checklist(acme, { slug: SLUG, items: [...scored, { ...scored[0], need: "Method", points: 45 }, { ...scored[0], need: "Too much", expect: 41 }] });
    expect(list.points).toBeUndefined();
    expect((list.not_kept as { need: string }[]).map((r) => r.need)).toEqual(["Method", "Too much"]);
    const { body } = await w.tools.pack(acme, { slug: SLUG });
    expect(body).toMatchObject({ points: { buyer: 100, at_least: ["70"], your_guess: 50, below: expect.stringContaining("Tell the owner") }, ask_references: expect.any(String), ask_people: expect.any(String), no_paper_shows: ["Company registration number", "VAT registration number"] });
    const cover = coverOf(w.put["s1/bid-pack-ldpw-12-2026.pdf"]!);
    for (const said of ["Papers it asks for: 1 of 2 ready", "What the buyer gives points for", "a guess by your Stick, not the buyer's score", "The buyer wants at least 70.", "stays below the 70 it needs", "Proven by: Tax clearance", "Not proven by a paper you keep here"]) expect(cover, said).toContain(said);
    expect(cover).not.toContain("References and people");
    // A phone number is proven by nobody, so nothing is said of it.
    expect(cover).not.toMatch(/015 534 1234 your business's record\. /);
  });

  it("puts in what the owner told, keeps it for the next bid, and drops what nobody wrote", async () => {
    const w = bid();
    w.heard.push("Vhembe District, fibre to 6 clinics, 2024, call Thandi. Sipho Ndou is our site manager with 9 years");
    await w.tools.checklist(acme, { slug: SLUG, items: [...ITEMS, ...scored] });
    const { body } = await w.tools.pack(acme, { slug: SLUG, references: [{ client: "Vhembe District", work: "fibre to 6 clinics", year: "2024", contact: "Thandi" }, { client: "Transnet", work: "towers" }], people: [{ name: "Sipho Ndou", role: "site manager", experience: "9 years" }] });
    expect(body.not_used).toEqual(["client: Transnet", "work: towers"]);
    expect(body.ask_references ?? body.ask_people).toBeUndefined();
    const cover = coverOf(w.put["s1/bid-pack-ldpw-12-2026.pdf"]!);
    for (const said of ["References and people", "Vhembe District", "fibre to 6 clinics", "Sipho Ndou"]) expect(cover, said).toContain(said);
    expect(cover).not.toContain("Transnet");
    expect(w.kept.get("facts/acme")).toMatchObject({ work: { references: [{ client: "Vhembe District" }], people: [{ name: "Sipho Ndou" }] } });
    // The next pack has them without being told again, and a clerk or another business gets nothing of it.
    expect((await w.tools.pack(acme, { slug: SLUG })).body.ask_references).toBeUndefined();
    expect((await w.tools.pack({ ...acme, requestedBy: "clerk" }, { slug: SLUG, people: [{ name: "Sipho" }] })).status).toBe(400);
    expect(w.kept.get("facts/globex")).toBeUndefined();
  });
});
