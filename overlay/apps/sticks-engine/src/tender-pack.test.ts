// A tender from its documents to the pack, with a made-up tender whose forms are laid out like the official ones. The
// files are read by the sandbox's own reader (poppler), so what a page looks like counts, not only its words.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OPEN_FILE_SCRIPT } from "../sandbox/open-file-script.js";
import { FormPdf } from "./form-pdf.js";
import { tenderReader, type ListedFile } from "./tender-files.js";
import { formsIn, handWork } from "./tender-forms.js";
import { byHand, type CheckItem, type PackStore } from "./tender-pack.js";
import { tenderTools, type TenderCall } from "./tender-tools.js";

const POPPLER = spawnSync("pdftotext", ["-v"]).status !== null;
const DOTS = ".".repeat(60);

/** Runs the sandbox's reader the way helper.ts does, without the sandbox around it. */
const helper = async (body: unknown) => {
  const { base64, archive, entry, first, sheets, page } = body as Record<string, unknown>;
  const dir = mkdtempSync(join(tmpdir(), "sticks-tender-"));
  try {
    writeFileSync(join(dir, "file"), Buffer.from(String(base64), "base64"));
    writeFileSync(join(dir, "ask.json"), JSON.stringify({ archive, entry, first, sheets, page }));
    const r = spawnSync("python3", ["-I", "-c", OPEN_FILE_SCRIPT], { cwd: dir });
    if (r.status) throw new Error(String(r.stderr));
    const answer = JSON.parse(readFileSync(join(dir, "answer.json"), "utf8")) as { pictures?: string[] };
    return { answer, pictures: (answer.pictures ?? []).map((n) => readFileSync(join(dir, n)).toString("base64")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const say = (pdf: FormPdf, ...lines: string[]) => lines.forEach((l) => pdf.para([l]));

/** The buyer's bid document: its rules, SBD 1, 4 and 6.1. */
function bidDocument(rules: string[]): Uint8Array {
  const pdf = new FormPdf();
  say(pdf, "BID LDPW 12/2026: SUPPLY AND INSTALLATION OF A FIBRE LINK", ...rules);
  pdf.newPage();
  say(pdf, "SBD 1", "PART A", "INVITATION TO BID");
  pdf.table([110, 125, 110, 125], [["BID NUMBER:", "LDPW 12/2026", "CLOSING DATE:", "18 JANUARY 2027"]]);
  pdf.table([470], [["BIDDING PROCEDURE ENQUIRIES MAY BE DIRECTED TO"]]);
  // The buyer left its own contact open: these are not the bidder's to fill in.
  pdf.table([150, 320], [["CONTACT PERSON", ""], ["TELEPHONE NUMBER", ""], ["E-MAIL ADDRESS", ""]]);
  pdf.table([470], [["SUPPLIER INFORMATION"]]);
  pdf.table([150, 320], [["NAME OF BIDDER", ""], ["POSTAL ADDRESS", ""], ["STREET ADDRESS", ""]], { minHeights: [20, 20, 20] });
  pdf.table([150, 50, 60, 60, 150], [["TELEPHONE NUMBER", "CODE", "", "NUMBER", ""]], { minHeights: [20] });
  pdf.table([150, 320], [["CELLPHONE NUMBER", ""], ["E-MAIL ADDRESS", ""], ["VAT REGISTRATION NUMBER", ""]], { minHeights: [20, 20, 20] });
  pdf.table([90, 90, 70, 30, 90, 100], [["SUPPLIER COMPLIANCE STATUS", "TAX COMPLIANCE SYSTEM PIN:", "", "OR", "CENTRAL SUPPLIER DATABASE No:", "MAAA"]]);
  pdf.newPage();
  say(pdf, "SBD 1", "PART B", "TERMS AND CONDITIONS FOR BIDDING", "1.2. ALL BIDS MUST BE SUBMITTED ON THE OFFICIAL FORMS PROVIDED-(NOT TO BE RE-TYPED) OR IN THE MANNER PRESCRIBED.", `SIGNATURE OF BIDDER: ${DOTS}`, `DATE: ${DOTS}`);
  pdf.newPage();
  say(pdf, "SBD 4", "BIDDER'S DISCLOSURE", "2.1 Is the bidder, or any of its directors, employed by the state? YES/NO");
  pdf.table([160, 150, 160], [["Full Name", "Identity Number", "Name of State institution"], ["", "", ""]], { minHeights: [0, 20] });
  pdf.y += 10;
  say(pdf, `I, the undersigned, (name) ${DOTS} in submitting the accompanying bid, do hereby make the following statements that I certify to be true:`);
  pdf.y += 30;
  for (const [left, right] of [["Signature", "Date"], ["Position", "Name of bidder"]] as const) {
    pdf.at(62, pdf.y, ".".repeat(50));
    pdf.at(300, pdf.y, ".".repeat(80));
    pdf.at(62, pdf.y + 12, left);
    pdf.at(300, pdf.y + 12, right);
    pdf.y += 60;
  }
  pdf.newPage();
  say(pdf, "SBD 6.1", "PREFERENCE POINTS CLAIM FORM IN TERMS OF THE PREFERENTIAL PROCUREMENT REGULATIONS 2022");
  pdf.table([170, 150, 150], [["The specific goals", "Number of points allocated", "Number of points claimed"], ["Local enterprise", "10", ""]]);
  pdf.y += 12;
  say(pdf, `4.3. Name of company/firm${DOTS}`, `4.4. Company registration number: ${DOTS}`, "4.5. TYPE OF COMPANY/ FIRM [TICK APPLICABLE BOX]", `SIGNATURE(S) OF TENDERER(S) ${DOTS}`);
  return pdf.bytes("Bid document");
}
const RULES = ["Closing date: 18 January 2027 at 11:00. Late bids will not be accepted.", "A compulsory briefing session will be held on 6 January 2027 at 10:00.", "Bidders must submit a valid Tax Compliance Status PIN.", "Bidders must attach a CIDB certificate, grade 3EP or higher.", "Bids must be deposited in the tender box at 43 Church Street, Polokwane."];

const taxPaper = (): Uint8Array => {
  const pdf = new FormPdf();
  say(pdf, "TAX COMPLIANCE STATUS of Mopani Network Services");
  return pdf.bytes("Tax");
};

const SLUG = "ocds-made-up-1";
const URL_BID = "https://tenders.example.gov.za/bid.pdf";
const RECORD = { name: "Mopani Network Services (Pty) Ltd", registration_number: "2019/123456/07", vat_number: "4123456789", telephone: "015 534 1234", email: "tenders@mopani.example" };

/** Two businesses on one engine; the stand-in for Pulsar answers each Stick for its own business alone. */
function world(files: Record<string, Uint8Array | Error> = { [URL_BID]: bidDocument(RULES) }) {
  const fetched: string[] = [];
  const kept = new Map<string, unknown>();
  const put: Record<string, Uint8Array> = {};
  const asked: string[] = [];
  const store: PackStore = {
    checklist: async (o, k, s) => (kept.get(`${o}/${k}/${s}`) as CheckItem[]) ?? [],
    keep: async (o, k, s, items, again) => {
      const all = [...(again ? [] : ((kept.get(`${o}/${k}/${s}`) as CheckItem[]) ?? [])), ...items];
      kept.set(`${o}/${k}/${s}`, all);
      return all;
    },
    facts: async (o) => (kept.get(`facts/${o}`) as object) ?? {},
    say: async (o, facts) => {
      const all = { ...((kept.get(`facts/${o}`) as object) ?? {}), ...facts };
      kept.set(`facts/${o}`, all);
      return all;
    },
  };
  const tools = tenderTools({
    reader: tenderReader({
      helper: helper as never,
      fetch: async (url) => {
        fetched.push(url);
        const f = files[url];
        if (f instanceof Uint8Array) return f;
        throw f ?? new Error("no such file");
      },
    }),
    store,
    put: async (stick, path, bytes) => void (put[`${stick}/${path}`] = bytes),
    today: () => "2026-12-28",
    pulsar: async (call, cmd, payload) => {
      asked.push(cmd);
      if (cmd.endsWith(".files")) {
        if (call.org !== "acme" || payload.slug !== SLUG) return { status: "error", message: "Only an accepted tender has documents to read." };
        const list: ListedFile[] = Object.keys(files).map((url) => ({ url, title: url.split("/").pop()! }));
        return { facts: { title: "Fibre link", number: "LDPW 12/2026", buyer: "Limpopo Works", closes: "2027-01-18 11:00" }, files: list };
      }
      if (cmd.endsWith(".business")) return call.requestedBy === "clerk" ? { status: "error", message: "Only who runs the business may ask this." } : { facts: RECORD, papers: { tax_clearance: { label: "Tax clearance", held: true, file: "tax.pdf", expires: "2027-03-01" }, cidb: { label: "CIDB certificate", held: false } } };
      if (cmd.endsWith(".paper")) return { name: "tax.pdf", content: Buffer.from(taxPaper()).toString("base64") };
      return {};
    },
  });
  return { tools, fetched, put, kept, asked };
}
const acme: TenderCall = { stick: "s1", org: "acme", job: {} };
const ITEMS = [
  { need: "Closing time", kind: "closing", file: "1", page: 1, words: "Closing date: 18 January 2027 at 11:00." },
  { need: "Briefing", kind: "briefing", file: "1", page: 1, words: "A compulsory briefing session will be held on 6 January 2027 at 10:00." },
  { need: "Tax compliance status", kind: "paper", file: "1", page: 1, words: "Bidders must submit a valid Tax Compliance Status PIN." },
  { need: "CIDB grade 3EP", kind: "grading", file: "1", page: 1, words: "Bidders must attach a CIDB certificate, grade 3EP or higher." },
  { need: "Hand in at the box", kind: "hand_in", file: "1", page: 1, words: "Bids must be deposited in the tender box at 43 Church Street, Polokwane." },
];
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
    const wrongPage = { ...ITEMS[0]!, need: "Closing, wrong page", page: 4 };
    const { body } = await w.tools.checklist(acme, { slug: SLUG, items: [...ITEMS, made, inTable, wrongPage, { ...ITEMS[0], file: "9" }] });
    expect(body.kept).toBe(6);
    expect((body.not_kept as { need: string }[]).map((r) => r.need)).toEqual(["Turnover", "Closing, wrong page", "Closing time"]);
    expect(body.look_once_more).toBeUndefined();
    expect(((await w.tools.checklist(acme, { slug: SLUG, items: [ITEMS[0]], start_again: true })).body.look_once_more as string)).toContain("how to hand in");
  });

  it("makes the pack: the facts on the buyer's own pages, and nothing where only a person may write", async () => {
    const w = world();
    expect((await w.tools.pack(acme, { slug: SLUG })).body.error).toContain("no checklist yet");
    await w.tools.checklist(acme, { slug: SLUG, items: ITEMS });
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
    expect(does["SBD 6.1"]).toContain("points you claim");
    // What the owner said is there for the next bid.
    expect(w.kept.get("facts/acme")).toMatchObject({ csd_number: "MAAA0123456" });
  });

  it("where the tender wants ink, nothing is typed on its forms unless the owner says so", async () => {
    const w = world({ [URL_BID]: bidDocument([...RULES, "All returnable forms must be completed in black ink, by hand."]) });
    await w.tools.checklist(acme, { slug: SLUG, items: ITEMS });
    const { body } = await w.tools.pack(acme, { slug: SLUG });
    expect(body).toMatchObject({ typed_on_forms: false, by_hand: { page: 1 } });
    const pages = typed(w.put["s1/bid-pack-ldpw-12-2026.pdf"]!);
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
    expect(handWork("Terms of reference")).toEqual([]);
  });

  it("knows when forms must be filled in with a pen, and that NOT TO BE RE-TYPED isn't that", () => {
    const doc = (text: string) => [{ id: "1", title: "a", source: { url: "" }, pages: 1, texts: new Map([[1, text]]), scanned: [], forms: [] }];
    expect(byHand(doc("Digitally completing any part of this document will lead to disqualification"))).toBeDefined();
    expect(byHand(doc("The document must be completed in black ink"))).toMatchObject({ file: "1", page: 1 });
    expect(byHand(doc("SUBMITTED ON THE OFFICIAL FORMS PROVIDED-(NOT TO BE RE-TYPED)"))).toBeUndefined();
    expect(byHand(doc("Bids are handed in at the tender box"))).toBeUndefined();
  });
});
