// The made-up world of the tender tests (tender-pack.test.ts, and tests/test_tender_pack_talks.py where a real model plays
// the Stick): a bid document laid out like the official forms, its reader, and two businesses on one engine.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPEN_FILE_SCRIPT } from "../sandbox/open-file-script.js";
import { FormPdf } from "./form-pdf.js";
import { tenderReader, type ListedFile } from "./tender-files.js";
import type { CheckItem, PackStore } from "./tender-pack.js";
import { tenderTools, type TenderCall } from "./tender-tools.js";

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
export function bidDocument(rules: string[]): Uint8Array {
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
export const RULES = ["Closing date: 18 January 2027 at 11:00. Late bids will not be accepted.", "A compulsory briefing session will be held on 6 January 2027 at 10:00.", "Bidders must submit a valid Tax Compliance Status PIN.", "Bidders must attach a CIDB certificate, grade 3EP or higher.", "Bids must be deposited in the tender box at 43 Church Street, Polokwane."];

const taxPaper = (): Uint8Array => {
  const pdf = new FormPdf();
  say(pdf, "TAX COMPLIANCE STATUS of Mopani Network Services");
  return pdf.bytes("Tax");
};

export const SLUG = "ocds-made-up-1";
export const URL_BID = "https://tenders.example.gov.za/bid.pdf";
export const RECORD = { name: "Mopani Network Services (Pty) Ltd", registration_number: "2019/123456/07", vat_number: "4123456789", telephone: "015 534 1234", email: "tenders@mopani.example" };

/** Two businesses on one engine; the stand-in for Pulsar answers each Stick for its own business alone. */
export function world(files: Record<string, Uint8Array | Error> = { [URL_BID]: bidDocument(RULES) }) {
  const fetched: string[] = [];
  const kept = new Map<string, unknown>();
  const put: Record<string, Uint8Array> = {};
  const asked: string[] = [];
  /** What the owner wrote to the Stick. */
  const heard = ["Our CSD is maaa 0123456, we are at 12 Irwin Street, Musina, 0900."];
  /** What Pulsar says of the buyer's published awards; an older one doesn't know the call. */
  const papers: Record<string, { label: string; held: boolean; file?: string; expires?: string }> = { tax_clearance: { label: "Tax clearance", held: true, file: "tax.pdf", expires: "2027-03-01" }, cidb: { label: "CIDB certificate", held: false } };
  const market: Record<string, unknown> = {};
  const store: PackStore = {
    checklist: async (o, k, s) => (kept.get(`${o}/${k}/${s}`) as CheckItem[]) ?? [],
    keep: async (o, k, s, items, again) => {
      const all = [...(again ? [] : ((kept.get(`${o}/${k}/${s}`) as CheckItem[]) ?? [])), ...items];
      kept.set(`${o}/${k}/${s}`, all);
      return all;
    },
    leaveOpen: async (o, _k, s, open) => void kept.set(`open/${o}/${s}`, open),
    openOf: async (o, s) => {
      const [, open] = [...kept].find(([key]) => (s ? key === `open/${o}/${s}` : key.startsWith(`open/${o}/`))) ?? [];
      return (open as string[]) ?? null;
    },
    facts: async (o) => (kept.get(`facts/${o}`) as object) ?? {},
    say: async (o, facts) => {
      const all = { ...((kept.get(`facts/${o}`) as object) ?? {}), ...facts };
      kept.set(`facts/${o}`, all);
      return all;
    },
    work: async (o) => ((kept.get(`facts/${o}`) as { work?: object }) ?? {}).work ?? {},
    sayWork: async (o, work) => {
      const all = { ...(await store.work(o)), ...work };
      await store.say(o, { work: all } as object);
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
    heard: async (call) => (call.org === "acme" && call.requestedBy !== "clerk" ? heard : []),
    put: async (stick, path, bytes) => void (put[`${stick}/${path}`] = bytes),
    today: () => "2026-12-28",
    pulsar: async (call, cmd, payload) => {
      asked.push(cmd);
      if (cmd.endsWith(".files")) {
        if (call.org !== "acme" || payload.slug !== SLUG) return { status: "error", message: "Only an accepted tender has documents to read." };
        const list: ListedFile[] = Object.keys(files).map((url) => ({ url, title: url.split("/").pop()! }));
        return { facts: { title: "Fibre link", number: "LDPW 12/2026", buyer: "Limpopo Works", closes: "2027-01-18 11:00" }, files: list };
      }
      if (cmd.endsWith(".business")) return call.requestedBy === "clerk" ? { status: "error", message: "Only who runs the business may ask this." } : { facts: RECORD, papers };
      if (cmd.endsWith(".market")) return market;
      if (cmd.endsWith(".paper")) return { name: "tax.pdf", content: Buffer.from(taxPaper()).toString("base64") };
      return {};
    },
  });
  return { tools, store, fetched, put, kept, asked, heard, market, papers };
}
export const acme: TenderCall = { stick: "s1", org: "acme", job: {} };
export const ITEMS = [
  { need: "Closing time", kind: "closing", file: "1", page: 1, words: "Closing date: 18 January 2027 at 11:00." },
  { need: "Briefing", kind: "briefing", file: "1", page: 1, words: "A compulsory briefing session will be held on 6 January 2027 at 10:00." },
  { need: "Tax compliance status", kind: "paper", file: "1", page: 1, words: "Bidders must submit a valid Tax Compliance Status PIN." },
  { need: "CIDB grade 3EP", kind: "grading", file: "1", page: 1, words: "Bidders must attach a CIDB certificate, grade 3EP or higher." },
  { need: "Hand in at the box", kind: "hand_in", file: "1", page: 1, words: "Bids must be deposited in the tender box at 43 Church Street, Polokwane." },
];
