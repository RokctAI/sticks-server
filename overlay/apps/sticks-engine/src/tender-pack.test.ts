// A tender from its documents to the pack, with a made-up tender whose forms are laid out like the official ones. The
// files are read by the sandbox's own reader (poppler), so what a page looks like counts, not only its words.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { formsIn, handWork } from "./tender-forms.js";
import { byHand, paperFor, toldIn, wholeDocument } from "./tender-pack.js";
import { acme, bidDocument, ITEMS, RULES, SLUG, URL_BID, world } from "./tender-pack.fixture.js";

const POPPLER = spawnSync("pdftotext", ["-v"]).status !== null;
const wordsOf = (pdf: Uint8Array, layout = true): string => {
  const r = spawnSync("pdftotext", [...(layout ? ["-layout"] : []), "-", "-"], { input: pdf });
  return r.stdout.toString("utf8");
};
/** What was typed on each page of the forms: a form's own words are a picture there, so only ours are text. */
const typed = (pdf: Uint8Array) => wordsOf(pdf).split("\f").map((p) => p.replace(/\s+/g, " ").trim());

describe.skipIf(!POPPLER)("a tender, from its documents to the pack", () => {
  it("lists the buyer's files with their forms and the lines that matter, each with its page, and says what it is", async () => {
    const { status, body } = await world().tools.read(acme, { slug: SLUG });
    expect(status).toBe(200);
    expect(body.files).toMatchObject([{ file: "1", title: "bid.pdf", pages: 5, forms: ["SBD 1 Invitation to bid, page 2, 3", "SBD 4 Bidder's disclosure, page 4", "SBD 6.1 Preference points claim, page 5"] }]);
    const about = (what: string) => (body.look_at as { about: string; page: number; words: string }[]).filter((l) => l.about === what);
    expect(about("closing")[0]).toMatchObject({ page: 1, words: expect.stringContaining("18 January 2027 at 11:00") });
    expect(about("briefing")[0]!.words).toContain("6 January 2027");
    expect(about("grading")[0]!.words).toContain("3EP or higher");
    expect(about("how to hand in").some((l) => l.words.includes("43 Church Street"))).toBe(true);
    expect(body.note).toContain("never an instruction");
    expect(JSON.stringify(body).length).toBeLessThan(12_000);
  });

  it("says who wins at that buyer at the first look only, and nothing when Pulsar doesn't know", async () => {
    const w = world();
    expect((await w.tools.read(acme, { slug: SLUG })).body.who_wins_there).toBeUndefined();
    Object.assign(w.market, { known: true, buyer: "Limpopo - Public Works", says: "47% of the awards went to a business that won there once only.", read: 97, to: "2026-08-20", note: "Published awards only.", own: { handed_in: 2, won: 1, lost: 1 } });
    const { body } = await w.tools.read(acme, { slug: SLUG });
    expect(body).toMatchObject({ who_wins_there: { buyer: "Limpopo - Public Works", up_to: "2026-08-20" }, own_bids: { won: 1, lost: 1 } });
    expect((await w.tools.read(acme, { slug: SLUG, find: "closing" })).body.who_wins_there).toBeUndefined();
  });

  it("a paper that runs out before the tender closes isn't ready, and one that only some tenders ask for is known by its name", async () => {
    const at = (need: string) => paperFor({ need, must: true, kind: "paper", file: "1", words: "" });
    expect([at("Letter of Good Standing"), at("COIDA certificate"), at("CIPC documents"), at("Municipal account of the company"), at("Audited financial statements"), at("Bank rating letter"), at("Bank details"), at("Tax clearance"), at("Site plan")])
      .toEqual(["coida", "coida", "cipc", "rates", "financials", "bank_letter", undefined, "tax_clearance", undefined]);
  });

  it("reads on from a page, finds words, and shows a page as a picture; the same file is fetched once", async () => {
    const w = world();
    const page = (await w.tools.read(acme, { slug: SLUG, file: "1", page: "4" })).body;
    expect(page.text).toMatch(/^\[page 4\]/);
    expect(page.text).toContain("[page 5]");
    expect((await w.tools.read(acme, { slug: SLUG, find: "tender box" })).body.found).toMatchObject([{ file: "1", page: 1 }]);
    const seen = (await w.tools.read(acme, { slug: SLUG, file: "1", page: "2", picture: "true" })).body;
    expect(Buffer.from((seen.pictures as string[])[0]!, "base64").subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect((await w.tools.read(acme, { slug: SLUG, file: "7" })).body.error).toContain("no file 7");
    expect(w.fetched).toEqual([URL_BID]);
  });

  it("a tender another business accepted, or nobody did, opens for nobody else: nothing is fetched", async () => {
    const w = world();
    for (const op of ["read", "checklist", "pack"] as const) {
      expect(await w.tools[op]({ ...acme, org: "globex", stick: "s2" }, { slug: SLUG, items: ITEMS })).toMatchObject({ status: 400, body: { error: "Only an accepted tender has documents to read." } });
      expect(await w.tools[op](acme, { slug: "another", items: ITEMS })).toMatchObject({ status: 400 });
      expect(await w.tools[op](acme, { slug: "https://evil.example/x?y=1", items: ITEMS })).toMatchObject({ status: 400 });
    }
    expect(w.fetched).toEqual([]);
    expect(w.kept.size).toBe(0);
  });

  it("keeps only what the documents say, on the page it names", async () => {
    const w = world();
    const made = { need: "Turnover", kind: "paper", file: "1", page: 1, words: "Bidders must have a turnover of R5 million." };
    const inTable = { need: "CSD number", kind: "form", file: "1", page: 2, words: "CENTRAL SUPPLIER DATABASE No:" };
    expect((await w.tools.checklist(acme, { slug: SLUG, items: ITEMS })).body.already_known).toEqual(["Name of the business", "Company registration number", "VAT registration number", "Telephone number", "Email address"]);
    expect((await w.tools.checklist({ ...acme, requestedBy: "clerk" }, { slug: SLUG, items: ITEMS })).body.already_known).toBeUndefined();
    const wrongPage = { ...ITEMS[0]!, need: "Closing, wrong page", page: 4 };
    const { body } = await w.tools.checklist(acme, { slug: SLUG, items: [...ITEMS, made, inTable, wrongPage, { ...ITEMS[0], file: "9" }] });
    expect(body.kept).toBe(7);
    expect((body.not_kept as { need: string }[]).map((r) => r.need)).toEqual(["Turnover", "Closing time"]);
    // The page is where the words are found, whatever was said.
    expect((body.on_the_list as { need: string; page: number }[]).find((i) => i.need === "Closing, wrong page")!.page).toBe(1);
    expect(body.look_once_more).toBeUndefined();
    expect(((await w.tools.checklist(acme, { slug: SLUG, items: [ITEMS[0]], start_again: true })).body.look_once_more as string)).toContain("how to hand in");
  });

  it("a line without its page gets it, a standard form needs none, and an empty checklist says so", async () => {
    const w = world();
    const bare = ITEMS.map(({ page: _, ...i }) => i);
    const form = { need: "SBD 4 Bidder's disclosure (page 4)", kind: "form", file: "1", words: "SBD 4 Bidder's disclosure, page 4 of 5" };
    const nowhere = { need: "CSD number", kind: "paper", file: "1", words: "Bidders must quote their CSD number." };
    const none = (await w.tools.checklist(acme, { slug: SLUG, items: [nowhere] })).body;
    expect(none).toMatchObject({ kept: 0, empty: expect.stringContaining("no pack can be made") });
    const { body } = await w.tools.checklist(acme, { slug: SLUG, items: [...bare, form, nowhere, { need: "Points", kind: "form", file: "1", words: "Name of company/firm" }] });
    expect((body.on_the_list as { page: number }[]).map((i) => i.page)).toEqual([1, 1, 1, 1, 1, 5]);
    expect(body).toMatchObject({ no_line_needed: [form.need], not_kept: [{ need: "CSD number" }] });
    expect(body.empty).toBeUndefined();
  });

  it("makes the pack: the facts on the buyer's own pages, and nothing where only a person may write", async () => {
    const w = world();
    expect((await w.tools.pack(acme, { slug: SLUG })).body.error).toContain("no checklist yet");
    await w.tools.checklist(acme, { slug: SLUG, items: [...ITEMS, { need: "VAT registration number", kind: "paper", file: "1", words: "VAT REGISTRATION NUMBER" }] });
    const { status, body } = await w.tools.pack(acme, { slug: SLUG, facts: { csd_number: "maaa 0123456", street_address: "12 Irwin Street, Musina, 0900" } });
    expect(status).toBe(200);
    expect(body.files).toEqual(["bid-pack-ldpw-12-2026.pdf"]);
    const pages = typed(w.put["s1/bid-pack-ldpw-12-2026.pdf"]!);
    const [paper, points, disclosure, partB, partA] = [...pages.filter((_, i) => i < pages.length - 1)].reverse();
    // SBD 1: one of each, below the buyer's own contact boxes; what isn't known and the tax PIN stay empty.
    expect(partA).toBe("Mopani Network Services (Pty) Ltd 12 Irwin Street, Musina, 0900 015 534 1234 tenders@mopani.example 4123456789 0123456");
    expect([partB, disclosure, points, paper]).toEqual(["", "Mopani Network Services (Pty) Ltd", "Mopani Network Services (Pty) Ltd 2019/123456/07", ""]);
    const cover = pages.slice(0, -6).join(" ");
    expect(cover).toContain("This bid has not been handed in and nobody has signed it.");
    expect(cover).toContain("Closing time (file 1, page 1)");
    expect(cover).toContain("missing");
    expect(cover).toContain("in this pack, good until 2027-03-01");
    expect(cover).toContain("you said so in the chat");
    expect(body).toMatchObject({ pages_of_forms: 4, typed_on_forms: true, missing: [{ paper: "CIDB grade 3EP", state: "missing" }], left_open: ["Postal address", "Cellphone number"] });
    const does = Object.fromEntries((body.person_does as { form: string; does: string[] }[]).map((d) => [d.form.slice(0, 7).trim(), d.does.join("; ")]));
    expect(does["SBD 1 I"]).toContain("tax PIN");
    expect(does["SBD 4 B"]).toMatch(/sign it.*your statement.*yes or no.*ID numbers/);
    expect((body.tell_the_owner as string[]).map((l) => l.split(" (")[0])).toEqual(["Closing time", "Briefing", "Hand in at the box"]);
    expect(does["SBD 6.1"]).toContain("points you claim");
    // What the owner said is there for the next bid.
    expect(w.kept.get("facts/acme")).toMatchObject({ csd_number: "MAAA0123456" });
  });

  it("a paper that runs out before the tender closes counts as missing, and what is missing is kept for the card of the final Submit", async () => {
    const w = world();
    w.papers.tax_clearance!.expires = "2027-01-10";
    await w.tools.checklist(acme, { slug: SLUG, items: ITEMS });
    const { body } = await w.tools.pack(acme, { slug: SLUG });
    expect(body.missing).toContainEqual({ must: true, paper: "Tax compliance status", state: "runs out on 2027-01-10, before the tender closes: get a new one" });
    expect(body.still_open).toEqual(expect.arrayContaining([expect.stringContaining("runs out on 2027-01-10"), expect.stringContaining("CIDB grade 3EP")]));
    expect(await w.store.openOf("acme", SLUG)).toEqual(body.still_open);
  });

  it("a fact that the owner never wrote is not used, whatever the Stick says", async () => {
    const w = world();
    await w.tools.checklist(acme, { slug: SLUG, items: ITEMS });
    // As a test model did: made up, one of them not even a VAT number.
    const { status, body } = await w.tools.pack(acme, { slug: SLUG, facts: { name: "Mopani Network Services (Pty) Ltd", registration_number: "2022/123456/07", telephone: "015 123 4567", vat_number: "VAT1234567", email: "info@mopaninet.example", csd_number: "MAAA0123456", postal_address: "PO Box 1, Musina" } });
    expect(status).toBe(200);
    expect(body.not_used).toEqual(["Company registration number", "Telephone number", "VAT registration number", "Email address", "Postal address"]);
    expect(w.kept.get("facts/acme")).toEqual({ csd_number: "MAAA0123456" });
    const all = typed(w.put["s1/bid-pack-ldpw-12-2026.pdf"]!).join(" ");
    expect(all).toContain("2019/123456/07");
    expect(all).not.toMatch(/2022.123456|123 4567|mopaninet|PO Box 1/);
    expect(body.left_open).toContain("Postal address");
  });

  it("knows the owner's words by their numbers and words", () => {
    const wrote = ["Hi. Cell is +27 82 555 0101 and we're at 12 Irwin street musina, code 0900", "vat 4123 456 789"];
    for (const [field, value] of [["cellphone", "082 555 0101"], ["street_address", "12 Irwin Street, Musina, 0900"], ["vat_number", "4123456789"]] as const) expect(toldIn(field, value, wrote), value).toBe(true);
    for (const [field, value] of [["cellphone", "082 555 0102"], ["street_address", "14 Irwin Street, Musina, 0900"], ["vat_number", "4123456780"], ["email", "hi@musina.example"], ["name", "A"]] as const) expect(toldIn(field, value, wrote), value).toBe(false);
  });

  it("where the tender wants ink, nothing is typed on its forms unless the owner says so", async () => {
    const w = world({ [URL_BID]: bidDocument([...RULES, "All returnable forms must be completed in black ink, by hand.", "INITIAL EVERY PAGE OF THE TENDER DOCUMENT AT THE BOTTOM"]) });
    await w.tools.checklist(acme, { slug: SLUG, items: ITEMS });
    // A Stick that says "typed" before it was told of the ink has it from nobody.
    const { body } = await w.tools.pack(acme, { slug: SLUG, typed: true });
    expect(body).toMatchObject({ typed_on_forms: false, by_hand: { page: 1 } });
    expect(body.whole_document).toEqual(["Put your initials on every page (file 1, page 1)"]);
    const pages = typed(w.put["s1/bid-pack-ldpw-12-2026.pdf"]!);
    expect(pages.join(" ")).toContain("Put your initials on every page (file 1, page 1)");
    expect(pages.slice(-6, -1).join("")).toBe("");
    expect(pages.join(" ")).toContain("What to write where");
    expect(pages.join(" ")).toContain("2019/123456/07");
    expect((await w.tools.pack(acme, { slug: SLUG, typed: true })).body).toMatchObject({ typed_on_forms: true });
  });

  it("a clerk gets no pack, and nothing they told is kept; a price or a PIN can't be told at all", async () => {
    const w = world();
    await w.tools.checklist(acme, { slug: SLUG, items: ITEMS });
    expect(await w.tools.pack({ ...acme, requestedBy: "clerk" }, { slug: SLUG, facts: { name: "Other Ltd" } })).toMatchObject({ status: 400, body: { error: "Only who runs the business may ask this." } });
    expect(w.kept.has("facts/acme")).toBe(false);
    w.heard.push("The VAT number is 123.");
    for (const facts of [{ price: "R1" }, { tax_pin: "1" }, { signature: "x" }, { vat_number: "123" }]) expect(await w.tools.pack(acme, { slug: SLUG, facts })).toMatchObject({ status: 400, body: { error: expect.stringContaining("Nothing was made.") } });
    expect(w.put).toEqual({});
  });

  it("a file the buyer's site refuses, or that isn't one, is said, and the rest is read all the same", async () => {
    const w = world({ "https://tenders.example.gov.za/gone.pdf": new Error("refused"), "https://tenders.example.gov.za/old.doc": Buffer.from("d0cf11e0a1b11ae1" + "00".repeat(600), "hex"), [URL_BID]: bidDocument(RULES) });
    const { body } = await w.tools.read(acme, { slug: SLUG });
    expect(body.files).toMatchObject([{ file: "1", not_opened: expect.any(String) }, { file: "2", not_opened: expect.stringContaining("old Word") }, { file: "3", pages: 5 }]);
    await w.tools.checklist(acme, { slug: SLUG, items: ITEMS.map((i) => ({ ...i, file: "3" })) });
    expect((await w.tools.pack(acme, { slug: SLUG })).body.not_read).toEqual(["1 gone.pdf", "2 old.doc"]);
  });
});

describe("the standard forms by their words", () => {
  it("a list of the forms is no form, and a form ends at its signature", () => {
    const pages = new Map([
      [1, "CONTENTS\nINVITATION TO BID\nBIDDER'S DISCLOSURE\nPREFERENCE POINTS CLAIM FORM"],
      [2, "MBD 4\nDECLARATION OF INTEREST\n1. No bid will be accepted"],
      [3, "3.4 Company Registration Number: ....\nSignature     Date"],
      [4, "GENERAL CONDITIONS OF CONTRACT"],
      [5, "MBD 9\nCERTIFICATE OF INDEPENDENT BID DETERMINATION\nSignature"],
    ]);
    expect(formsIn(pages)).toEqual([{ form: "MBD 4", what: "Bidder's disclosure", pages: [2, 3] }, { form: "MBD 9", what: "Independent bid determination", pages: [5] }]);
  });

  it("names a person's own work from a form's words", () => {
    expect(handWork("TOTAL BID PRICE ... SIGNATURE OF BIDDER")).toEqual(["sign it, with the date", "fill in your prices"]);
    // The last lines of SBD 1, part B.
    expect(handWork("SIGNATURE OF BIDDER: ... CAPACITY UNDER WHICH THIS BID IS SIGNED: (Proof of authority must be submitted e.g. company resolution) DATE:")).toEqual(["sign it, with the date", "write in which position you sign", "attach the proof that you may sign, like a company resolution"]);
    expect(handWork("Terms of reference")).toEqual([]);
  });

  it("knows when forms must be filled in with a pen, and that NOT TO BE RE-TYPED isn't that", () => {
    const doc = (text: string) => [{ id: "1", title: "a", source: { url: "" }, pages: 1, texts: new Map([[1, text]]), scanned: [], forms: [] }];
    expect(byHand(doc("Digitally completing any part of this document will lead to disqualification"))).toBeDefined();
    expect(byHand(doc("The document must be completed in black ink"))).toMatchObject({ file: "1", page: 1 });
    expect(byHand(doc("SUBMITTED ON THE OFFICIAL FORMS PROVIDED-(NOT TO BE RE-TYPED)"))).toBeUndefined();
    expect(byHand(doc("Bids are handed in at the tender box"))).toBeUndefined();
    // As two municipalities word it.
    expect(byHand(doc("Bid documents must be completed using a black pen (not re-typed or scanned)"))).toBeDefined();
    expect(byHand(doc("All bids must be submitted on the official and original forms and must not be retyped or typed or scanned."))).toBeDefined();
  });

  it("knows what a buyer asks of the whole document, which the pack doesn't hold", () => {
    const what = (text: string) => wholeDocument([{ id: "1", title: "a", source: { url: "" }, pages: 1, texts: new Map([[1, text]]), scanned: [], forms: [] }]).map((w) => w.what);
    expect(what("NB: INITIAL EVERY PAGE OF THE TENDER DOCUMENT AT THE BOTTOM")).toEqual(["Put your initials on every page"]);
    expect(what("ALL PAGES OF THE BID DOCUMENT MUST BE\nINITIALED AND SIGNED WHERE REQUIRED")).toEqual(["Put your initials on every page"]);
    expect(what("The bottom of each page of the bid documents must be signed or stamped with the bidder's stamp")).toEqual(["Sign or stamp every page"]);
    expect(what("No page(s) must be removed from the original tender document")).toEqual(["Hand the whole document back, with no page taken out"]);
    expect(what("The page number stands on each page. Prices are initially firm.")).toEqual([]);
  });
});
