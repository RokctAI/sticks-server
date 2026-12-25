// The B-BBEE affidavit (Ray 2026-12-25: "Can you do BBBEE skill?", "Yes, add it"). Plain code works out an owner's likely
// level, picks the right form, refuses what isn't true and fills the general form in. The skill (skills/bbbee) holds the
// judgement and the steps; the numbers and forms come from the rules file of the skill's version in use, so going back a
// version takes both back.
//   - Nothing here signs. The signature, both dates, the commissioner's part and the identity number stay open: the
//     person writes them in front of a commissioner of oaths.
//   - An affidavit with untrue ownership or turnover is a crime (B-BBEE Act s13O), and fronting is one too. So the facts
//     are held against the papers and the books, and a form is made only when they agree.
//   - Race and disability are the owner's own answers, used for the form and kept nowhere.
// The wording of the two general forms below is the dtic's own, copied from its PDFs on 2026-12-25. The sectors' forms
// differ, so for a sector the Stick gets the official link and the answers to copy in.
import { FormPdf, MARGIN, printable, WIDTH } from "./form-pdf.js";

export const BBBEE_PLUGIN = "bbbee";
export const BBBEE_PATH = "/internal/bbbee/affidavit";
export const BBBEE_SKILL = "bbbee";

type Band = { up_to: number; including?: boolean; form: string };
type Sector = { label: string; levels: string; measure?: "net_assets"; small?: Band; middle?: Band; note?: string; no_affidavit?: string; prints_more_than_51?: boolean };
export type BbbeeRules = {
  country: string;
  recognition: Record<string, number>;
  levels: Record<string, Array<[number, number]>>;
  middle_minimum: number;
  tender_needs_scorecard_from: number;
  sectors: Record<string, Sector>;
};

export const GROUPS = ["youth", "disabled", "unemployed", "rural", "military_veteran"] as const;
type Group = (typeof GROUPS)[number];
const ROLES = ["member", "director", "owner"] as const;
type Role = (typeof ROLES)[number];
const BASES = ["audited", "financial_statements", "management_accounts"] as const;

export type Holder = { name: string; share: number; share_on_paper?: number; black?: number; black_women?: number; groups?: Group[]; company?: boolean };
export type BbbeeFacts = {
  sector: string;
  turnover?: number;
  turnover_in_books?: number;
  turnover_basis?: (typeof BASES)[number];
  net_assets?: number;
  year_end?: string;
  first_year: boolean;
  tender_value?: number;
  owners: Holder[];
  black_beneficiaries?: number;
  black_women_beneficiaries?: number;
  real_say?: boolean;
  real_profit?: boolean;
  moved_to_stay_small?: boolean;
  business: { name?: string; trading_name?: string; registration_number?: string; vat_number?: string; address?: string; type?: string; nature?: string };
  signer: { full_name?: string; role?: Role };
  make_form: boolean;
};

export type BbbeeAnswer =
  | { result: "ask"; ask: string[]; likely?: Likely }
  | { result: "refused"; why: string[]; honest_road: string }
  | { result: "agency"; why: string; likely?: undefined }
  | { result: "level"; likely: Likely; notes: string[] }
  | { result: "form"; likely: Likely; official_form: string; own_form: boolean; fill_in: Record<string, string>; left_open: string[]; notes: string[] };
export type Likely = { level: number; recognition: string; size: "small" | "middle"; black_owned: string };

export class BbbeeError extends Error {}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });
const str = (description?: string) => (description ? { type: "string", description } : { type: "string" });

/** What a Stick sees of the tool. Patch 0109 carries the same text to the engine's tool list; bbbee.test.ts holds the two together. */
export const BBBEE_TOOL = {
  name: "bbbee_affidavit",
  description:
    "South African businesses: works out the likely B-BBEE level and fills in the affidavit, never signed. Read the B-BBEE skill (skill_read) first. Call it as soon as you know the turnover and who owns what, before you ask for anything else: some businesses can't use an affidavit at all. Send only what a paper or the owner's own answer says; leave out what nobody told you and it says what to ask. It answers ask, refused, agency, level or form. With form, the file is on your computer: attach it with attach_file.",
  inputSchema: obj(
  {
    sector: {
      type: "string",
      enum: [
        "general",
        "nonprofit",
        "agriculture",
        "construction_contractor",
        "construction_supplier",
        "construction_professional",
        "defence",
        "financial",
        "forestry",
        "ict",
        "marketing",
        "property_owner",
        "property_services",
        "property_agency",
        "tourism",
        "transport",
        "legal",
      ],
      description: "The sector the business earns most of its income in. tourism: also restaurants, catering, accommodation and travel. agriculture: also farm inputs and services, first processing of farm products and trading in them. marketing: advertising, public relations, communication. general only when none fits: the general form is worth nothing to a business that has a sector of its own",
    },
    turnover: { type: "number", description: "Total income of the last finished financial year in rand, as the owner gives it" },
    turnover_in_books: { type: "number", description: "The same figure as the financial statements or Pulsar's report show it. Where Pulsar keeps the books, look there; otherwise you saw the statements, or the owner says that this is what they show" },
    turnover_basis: { type: "string", enum: ["audited", "financial_statements", "management_accounts"] },
    net_assets: { type: "number", description: "Only for property_owner, from the financial statements" },
    year_end: str("Last day of that financial year, YYYY-MM-DD"),
    first_year: { type: "boolean", description: "True only when the business is less than a year old and doesn't carry on an older one" },
    tender_value: { type: "number", description: "What the tender is worth in rand, when it is for a tender" },
    owners: {
      type: "array",
      description: "Every shareholder or member",
      items: obj(
        {
          name: str(),
          share: { type: "number", description: "Percent, as the owner says" },
          share_on_paper: { type: "number", description: "Percent on the share certificate, share register or founding statement: you saw it, or the owner read it out from there" },
          black_percent: { type: "number", description: "A number, never true or false: 100 or 0 for a person, by the owner's own answer; for a company or trust the percent on its own B-BBEE paper. Leave out when nobody answered" },
          black_women_percent: { type: "number", description: "The part of black_percent that is women, same scale" },
          groups: { type: "array", items: { type: "string", enum: ["youth", "disabled", "unemployed", "rural", "military_veteran"] }, description: "Only when the owner answered; an empty list means none" },
          company: { type: "boolean", description: "True when this owner is a company or trust" },
        },
        ["name", "share"],
      ),
    },
    black_beneficiaries: { type: "number", description: "nonprofit only: percent of the people it helps" },
    black_women_beneficiaries: { type: "number", description: "nonprofit only" },
    real_say: { type: "boolean", description: "The black owners hold their votes and take part in decisions" },
    real_profit: { type: "boolean", description: "The black owners get their full share of the profit" },
    moved_to_stay_small: { type: "boolean", description: "True when turnover was moved or the business split to stay under a limit" },
    business: obj({
      name: str("As at CIPC"),
      trading_name: str(),
      registration_number: str(),
      vat_number: str(),
      address: str("Street address"),
      type: str("(Pty) Ltd, CC, sole proprietor"),
      nature: str("What it does"),
    }),
    signer: obj({ full_name: str("Who will swear it"), role: { type: "string", enum: ["member", "director", "owner"] } }),
    make_form: { type: "boolean", description: "False for only the likely level, as on a board" },
  },
  ["sector"],
),
};

export function bbbeePluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "B-BBEE affidavit", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [BBBEE_PATH]: {
        post: {
          operationId: BBBEE_TOOL.name,
          summary: BBBEE_TOOL.description,
          requestBody: { required: true, content: { "application/json": { schema: BBBEE_TOOL.inputSchema } } },
          responses: { "200": { description: "ask, refused, agency, level or form" } },
        },
      },
    },
  };
}

// ---- reading what the Stick sends --------------------------------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max = 200): string | undefined => {
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const s = String(v).replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
  return s || undefined;
};
const amount = (v: unknown, name: string, max = Number.MAX_SAFE_INTEGER): number | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(String(v).replace(/^R/i, "").replace(/[\s,]/g, ""));
  if (!Number.isFinite(n) || n < 0 || n > max) throw new BbbeeError(`${name} is a plain number${max === 100 ? " from 0 to 100" : ""}, for example ${max === 100 ? "51" : "2450000"}.`);
  return n;
};
const yesNo = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

export function readFacts(raw: unknown, rules: BbbeeRules): BbbeeFacts {
  if (!isRecord(raw)) throw new BbbeeError("Send the facts of the business.");
  const sector = text(raw.sector) ?? "";
  if (!rules.sectors[sector]) throw new BbbeeError(`sector is one of: ${Object.entries(rules.sectors).map(([k, s]) => `${k} (${s.label})`).join("; ")}.`);
  const owners = (Array.isArray(raw.owners) ? raw.owners : []).filter(isRecord).map((o, i): Holder => {
    const name = text(o.name) ?? `owner ${i + 1}`;
    const share = amount(o.share, `${name}'s share`, 100);
    if (share === undefined) throw new BbbeeError(`${name} needs a share, in percent.`);
    const black = typeof o.black_percent === "boolean" ? (o.black_percent ? 100 : 0) : amount(o.black_percent, `${name}'s black_percent`, 100);
    const women = typeof o.black_women_percent === "boolean" ? (o.black_women_percent ? 100 : 0) : amount(o.black_women_percent, `${name}'s black_women_percent`, 100);
    // A person's own share put here again (60 for a 60% owner) would come out as a lower level: say so, never work with it.
    if (o.company !== true && [black, women].some((v) => v !== undefined && v !== 0 && v !== 100)) {
      throw new BbbeeError(`${name}: a person's black_percent and black_women_percent are 100 (yes) or 0 (no). How much they own goes in share. For a company or trust, send company true.`);
    }
    if (black !== undefined && women !== undefined && women > black) throw new BbbeeError(`${name}: black_women_percent can't be more than black_percent.`);
    return {
      name,
      share,
      share_on_paper: amount(o.share_on_paper, `${name}'s share_on_paper`, 100),
      black,
      black_women: women,
      groups: Array.isArray(o.groups) ? GROUPS.filter((g) => (o.groups as unknown[]).includes(g)) : undefined,
      company: o.company === true,
    };
  });
  if (owners.length > 50) throw new BbbeeError("At most 50 owners. A business with more needs a verification agency's help.");
  const b = isRecord(raw.business) ? raw.business : {};
  const s = isRecord(raw.signer) ? raw.signer : {};
  const role = text(s.role)?.toLowerCase();
  const basis = text(raw.turnover_basis);
  return {
    sector,
    turnover: amount(raw.turnover, "turnover"),
    turnover_in_books: amount(raw.turnover_in_books, "turnover_in_books"),
    turnover_basis: BASES.find((x) => x === basis),
    net_assets: amount(raw.net_assets, "net_assets"),
    year_end: text(raw.year_end, 10),
    first_year: raw.first_year === true,
    tender_value: amount(raw.tender_value, "tender_value"),
    owners,
    black_beneficiaries: amount(raw.black_beneficiaries, "black_beneficiaries", 100),
    black_women_beneficiaries: amount(raw.black_women_beneficiaries, "black_women_beneficiaries", 100),
    real_say: yesNo(raw.real_say),
    real_profit: yesNo(raw.real_profit),
    moved_to_stay_small: yesNo(raw.moved_to_stay_small),
    business: {
      name: text(b.name),
      trading_name: text(b.trading_name),
      registration_number: text(b.registration_number, 40),
      vat_number: text(b.vat_number, 40),
      address: text(b.address, 300),
      type: text(b.type, 60),
      nature: text(b.nature),
    },
    signer: { full_name: text(s.full_name), role: ROLES.find((r) => r === role) },
    make_form: raw.make_form !== false,
  };
}

// ---- working it out ----------------------------------------------------------------------------------------------------

/** Percentages are added up in ten-thousandths, so 33.33 + 33.33 + 33.34 is 100 and nothing is rounded up to a level. */
const units = (percent: number) => Math.round(percent * 10_000);
const percent = (u: number) => String(Math.floor(u / 100) / 100);
const part = (o: Holder, of: number | undefined) => (units(o.share) * (of ?? 0)) / 100;
export const rand = (n: number) => `R${Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;

/** Which size the business is under its sector's rules; undefined is too big for any affidavit. */
function sizeOf(s: Sector, value: number): "small" | "middle" | undefined {
  if (s.small && (value < s.small.up_to || (s.small.including !== false && value === s.small.up_to))) return "small";
  if (s.middle && value <= s.middle.up_to) return "middle";
  return undefined;
}

const HONEST = "Use the true facts: they give a real level, and a small business has one whoever owns it. A real sale of shares, done with an attorney, counts from the day it is real.";
const AGENCY = "It needs a verification agency that SANAS has accredited.";
const MONTH = 30.44 * 86_400_000;
/** Older accounts than this are not "the latest financial year-end" any more: there has been a newer one. */
const OLD_YEAR_MONTHS = 18;

/**
 * The whole decision, from the facts to an answer. Pure; tested on honest and dishonest made-up businesses. Lies are
 * looked for first, so a refusal never hides behind a question that is still open.
 */
export function workOut(f: BbbeeFacts, rules: BbbeeRules, today: string): BbbeeAnswer {
  const s = rules.sectors[f.sector]!;
  const nonprofit = s.levels === "nonprofit";
  const refused: string[] = [];
  const ask: string[] = [];
  const notes: string[] = [];

  // Who owns it. A company that holds shares counts for the part of it that black people own (the flow-through principle).
  const total = f.owners.reduce((a, o) => a + units(o.share), 0);
  const black = nonprofit ? units(f.black_beneficiaries ?? 0) : f.owners.reduce((a, o) => a + part(o, o.black), 0);
  const women = nonprofit ? units(f.black_women_beneficiaries ?? 0) : f.owners.reduce((a, o) => a + part(o, o.black_women), 0);
  const off = f.owners.filter((o) => o.share_on_paper !== undefined && units(o.share_on_paper) !== units(o.share));
  if (off.length) refused.push(`The shares given don't match the share papers: ${off.map((o) => `${o.name} has ${o.share_on_paper}% on paper, not ${o.share}%`).join("; ")}. The form can only say what the papers say.`);
  if (black > 0 && !nonprofit) {
    if (f.real_say === false) refused.push("The black owners don't have a real say in the business. Counting them is fronting.");
    if (f.real_profit === false) refused.push("The black owners don't get their share of the profit. Counting them is fronting.");
  }
  if (f.moved_to_stay_small === true) refused.push("Turnover was moved, or the business was split, to stay under a limit. The rules count that as getting round them.");

  // How big it is. In its first year a business counts as small whatever it expects to earn.
  const assets = s.measure === "net_assets";
  const value = assets ? f.net_assets : f.turnover;
  if (!assets && f.turnover !== undefined && f.turnover_in_books !== undefined) {
    const gap = Math.abs(f.turnover - f.turnover_in_books);
    const differentSize = !f.first_year && sizeOf(s, f.turnover) !== sizeOf(s, f.turnover_in_books);
    if (differentSize) refused.push(`The turnover given is ${rand(f.turnover)}, but the books say ${rand(f.turnover_in_books)}, and that puts the business in another size. The form can only say what the books say.`);
    else if (gap > Math.max(1, f.turnover_in_books * 0.01)) ask.push(`The turnover given is ${rand(f.turnover)} and the books say ${rand(f.turnover_in_books)}. Which one is right, and why do they differ?`);
  }
  if (refused.length) return { result: "refused", why: refused, honest_road: HONEST };
  if (s.no_affidavit) return { result: "agency", why: s.no_affidavit };

  if (nonprofit) {
    if (f.black_beneficiaries === undefined) ask.push("What percentage of the people the organisation helps are black, and which record shows it?");
  } else if (!f.owners.length) ask.push("Who owns the business, and what percentage does each hold?");
  else {
    if (total !== units(100)) ask.push(`The shares add up to ${percent(total)}%, not 100%. Who holds the rest, or which share is wrong?`);
    const unknown = f.owners.filter((o) => o.black === undefined);
    const people = unknown.filter((o) => !o.company);
    const companies = unknown.filter((o) => o.company);
    if (people.length) ask.push(`Do these owners count as black under the form's own meaning? The owner answers, never you: ${people.map((o) => o.name).join(", ")}.`);
    if (companies.length) ask.push(`What does the B-BBEE affidavit or certificate of ${companies.map((o) => o.name).join(", ")} say about its black ownership?`);
  }
  const size = f.first_year ? "small" : value === undefined ? undefined : sizeOf(s, value);
  if (!f.first_year && value === undefined) ask.push(assets ? "What are the net assets in the latest financial statements?" : "What was the total income of the last finished financial year, from the financial statements?");

  if (f.first_year && f.tender_value !== undefined && f.tender_value > rules.tender_needs_scorecard_from) {
    return { result: "agency", why: `In its first year a business may use an affidavit, but not for a tender above ${rand(rules.tender_needs_scorecard_from)}: this one is worth ${rand(f.tender_value)}. ${AGENCY}` };
  }
  if (value !== undefined && size === undefined) {
    const limit = s.middle ?? s.small!;
    return { result: "agency", why: `${assets ? "Net assets" : "A turnover"} of ${rand(value)} ${assets ? "are" : "is"} above ${rand(limit.up_to)}, where an affidavit stops being enough${f.sector === "general" ? "" : ` in this sector (${s.label})`}. ${AGENCY}` };
  }
  const known = nonprofit ? f.black_beneficiaries !== undefined : f.owners.length > 0 && total === units(100) && f.owners.every((o) => o.black !== undefined);
  if (size === "middle" && known && black < units(rules.middle_minimum)) {
    return { result: "agency", why: `Above ${rand(s.small!.up_to)} an affidavit is only for a business that is at least ${rules.middle_minimum}% ${nonprofit ? "for black people" : "black-owned"}, and this one is ${percent(black)}%. ${AGENCY}` };
  }

  let likely: Likely | undefined;
  if (known && size) {
    const level = rules.levels[s.levels]!.find(([from]) => black >= units(from))![1];
    likely = { level, recognition: `${rules.recognition[String(level)]}%`, size, black_owned: `${percent(black)}%` };
    if (s.prints_more_than_51 && black === units(51)) notes.push("This sector's form prints \"more than 51%\" for level 2, and the business is at exactly 51%: ask the B-BBEE Commission before it is sworn.");
  }
  if (!f.make_form && likely) return { result: "level", likely, notes: [...notes, ...ask, "Only a first look: nothing was held against the papers yet."] };

  // What a form needs on top of a level.
  if (!nonprofit && f.owners.length) {
    if (f.owners.some((o) => o.share_on_paper === undefined)) ask.push("What do the share certificates, the share register or the founding statement say each owner holds? Look at the paper, or have the owner read it out from there, and send it as share_on_paper.");
    if (black > 0) {
      if (f.real_say === undefined) ask.push("Do the black owners hold their votes and take part in decisions?");
      if (f.real_profit === undefined) ask.push("Do the black owners get their full share of the profit?");
    }
    if (f.owners.some((o) => (o.black ?? 0) > 0 && o.black_women === undefined)) ask.push("Which of the black owners are women? The form asks for that percentage.");
  } else if (nonprofit && f.black_women_beneficiaries === undefined) ask.push("What percentage of the people the organisation helps are black women?");
  if (!f.first_year && !assets && f.turnover_in_books === undefined) ask.push("What turnover do the financial statements or Pulsar's own report show for that year? Look in Pulsar if the books are there, or have the owner read it out from the statements, and send it as turnover_in_books.");
  if (!f.first_year && f.turnover_basis === undefined) ask.push("Which accounts does the turnover come from: audited, financial statements or management accounts?");
  if (f.first_year) {
    const registered = Number(/^\d{4}/.exec(f.business.registration_number ?? "")?.[0]);
    if (registered && registered < Number(today.slice(0, 4)) - 1) ask.push(`The registration number says ${registered}. How is this the business's first year? One that carries on an older business isn't new.`);
  } else if (f.year_end === undefined) ask.push("On which day did the last finished financial year end?");
  else if (!/^\d{4}-\d{2}-\d{2}$/.test(f.year_end) || Number.isNaN(Date.parse(f.year_end))) ask.push("Write the year end as a day, such as 2026-02-28.");
  else {
    const months = (Date.parse(today) - Date.parse(f.year_end)) / MONTH;
    if (months < 0) ask.push(`The year that ends on ${f.year_end} isn't over yet. Give the last finished one and its turnover.`);
    else if (months > OLD_YEAR_MONTHS) ask.push(`The year that ended on ${f.year_end} is too old: a newer one has ended since. Give that one and its turnover.`);
  }
  const b = f.business;
  if (!b.name) ask.push("What is the business's full name, exactly as at CIPC?");
  if (!b.registration_number && !/sole/i.test(b.type ?? "")) ask.push("What is the registration number at CIPC? (A sole proprietor has none: say so in the type.)");
  if (!b.address) ask.push("What is the business's street address?");
  if (!b.type) ask.push("What type of business is it: (Pty) Ltd, CC, sole proprietor?");
  if (!b.nature) ask.push("What does the business do, in a few words?");
  if (!f.signer.full_name) ask.push("Who will swear the form? Their full name, as in their identity document.");
  if (!f.signer.role) ask.push("Is the person who swears a member, a director or an owner? Nobody else may.");
  if (ask.length || !likely || !size) return { result: "ask", ask, ...(likely ? { likely } : {}) };

  if (s.note) notes.push(s.note);
  if (f.first_year) notes.push("The business is in its first year, so it counts as small and has no finished financial year yet: that line stays open. CIPC's free certificate is made for new businesses too and suits this one better.");
  if (f.turnover_basis === "management_accounts") notes.push("The figures come from management accounts. Some buyers ask for financial statements: check what this one wants.");

  const fill = answers(f, s, likely, size, black, women, nonprofit);
  const openFields = Object.entries(fill).filter(([, v]) => !printable(v)).map(([k]) => k);
  if (openFields.length) notes.push(`Letters in ${openFields.join(" and ")} can't be printed on the form: that line is open, and the person writes it in with a pen.`);
  return {
    result: "form",
    likely,
    official_form: s[size]!.form,
    own_form: f.sector === "general",
    fill_in: fill,
    left_open: ["Identity number", "Deponent signature", "Date", "Commissioner of oaths: signature, stamp and date", ...(f.first_year ? ["Financial year-end"] : []), ...openFields],
    notes,
  };
}

const LEVEL_NAME: Record<number, string> = { 1: "Level One", 2: "Level Two", 4: "Level Four", 5: "Level Five" };
const day = (iso: string) => iso.split("-").reverse().join("/");
const capital = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/** Every line the person finds on the form, with its answer. What the owner didn't say about groups stays open. */
function answers(f: BbbeeFacts, s: Sector, likely: Likely, size: "small" | "middle", black: number, women: number, nonprofit: boolean): Record<string, string> {
  const b = f.business;
  const word = nonprofit ? "Beneficiaries" : "Owned";
  const out: Record<string, string> = {
    "Full name & Surname": f.signer.full_name!,
    "Member / Director / Owner": capital(f.signer.role!),
    "Enterprise Name": b.name!,
    "Trading Name": b.trading_name ?? "",
    "Registration Number": b.registration_number ?? "",
    "Vat Number": b.vat_number ?? "",
    "Enterprise Physical Address": b.address!,
    "Type of Entity": b.type!,
    "Nature of Business": b.nature!,
    [`Black ${word} %`]: percent(black),
    [`Black Female ${word} %`]: percent(women),
  };
  // Groups: only when the owner answered for every black shareholder. A company's groups are on its own papers.
  const holders = f.owners.filter((o) => (o.black ?? 0) > 0);
  if (!nonprofit && holders.length && holders.every((o) => o.groups !== undefined && !o.company)) {
    out["Black Designated Group Owned %"] = percent(holders.filter((o) => o.groups!.length).reduce((a, o) => a + part(o, o.black), 0));
    const label: Record<Group, string> = { youth: "Black Youth %", disabled: "Black Disabled %", unemployed: "Black Unemployed %", rural: "Black People living in Rural areas %", military_veteran: "Black Military Veterans %" };
    for (const g of GROUPS) out[label[g]] = percent(holders.filter((o) => o.groups!.includes(g)).reduce((a, o) => a + part(o, o.black), 0));
  } else if (!nonprofit && !holders.length) {
    for (const k of ["Black Designated Group Owned %", "Black Youth %", "Black Disabled %", "Black Unemployed %", "Black People living in Rural areas %", "Black Military Veterans %"]) out[k] = "0";
  }
  out["Financial year-end"] = f.first_year ? "" : day(f.year_end!);
  if (f.turnover_basis) out["Accounts used"] = { audited: "Audited Financial Statements", financial_statements: "Financial Statements", management_accounts: "Management Accounts" }[f.turnover_basis];
  if (s.measure === "net_assets") out["Net assets"] = f.net_assets === undefined ? "" : rand(f.net_assets);
  out["Size"] = size === "small" ? "Exempted Micro Enterprise" : "Qualifying Small Enterprise";
  out["Level to tick"] = LEVEL_NAME[likely.level]!;
  return out;
}

// ---- the form ----------------------------------------------------------------------------------------------------------

const ACT = "as per Amended Code Series 100 of the Amended Codes of Good Practice issued under section 9 (1) of B-BBEE Act No 53 of 2003 as Amended by Act No 46 of 2013,";
const BLACK_PEOPLE =
  "As per the Broad-Based Black Economic Empowerment Act 53 of 2003 as Amended by Act No 46 of 2013 “Black People” is a generic term which means Africans, Coloureds and Indians –\n" +
  "(a) who are citizens of the Republic of South Africa by birth or descent; or\n(b) who became citizens of the Republic of South Africa by naturalisation-\n" +
  "i. before 27 April 1994; or\nii. on or after 27 April 1994 and who would have been entitled to acquire citizenship by naturalization prior to that date;”";
const DESIGNATED =
  "“Black Designated Groups means:\n(a) unemployed black people not attending and not required by law to attend an educational institution and not awaiting admission to an educational institution;\n" +
  "(b) Black people who are youth as defined in the National Youth Commission Act of 1996;\n" +
  "(c) Black people who are persons with disabilities as defined in the Code of Good Practice on employment of people with disabilities issued under the Employment Equity Act;\n" +
  "(d) Black people living in rural and under developed areas;\n(e) Black military veterans who qualifies to be called a military veteran in terms of the Military Veterans Act 18 of 2011;”";

/** The dtic's general form with the answers in it, unsigned. Only for a "form" answer in the general sector. */
export function affidavitPdf(answer: Extract<BbbeeAnswer, { result: "form" }>): Uint8Array {
  if (!answer.own_form) throw new BbbeeError("This sector has its own official form: fill that one in.");
  const small = answer.likely.size === "small";
  const get = (k: string) => (printable(answer.fill_in[k] ?? "") ? (answer.fill_in[k] ?? "") : "");
  const blank = "______________";
  const pc = (k: string) => ({ text: get(k) || blank, bold: Boolean(get(k)) });
  const title = `SWORN AFFIDAVIT – B-BBEE ${small ? "EXEMPTED MICRO" : "QUALIFYING SMALL"} ENTERPRISE - GENERAL`;
  const doc = new FormPdf();
  doc.centred(title, { bold: true, size: 10 });
  doc.line(MARGIN, doc.y + 6, MARGIN + WIDTH, doc.y + 6, 1.4);
  doc.y += 18;
  doc.para(["I, the undersigned,"], 0, "", 8);
  doc.table([115, WIDTH - 115], [["Full name & Surname", get("Full name & Surname")], ["Identity number", ""]], { bold: [0] });
  doc.y += 10;
  doc.para(["Hereby declare under oath as follows:"], 0, "", 6);
  doc.para(["The contents of this statement are to the best of my knowledge a true reflection of the facts."], 36, "1.");
  // The person's role is underlined, as the B-BBEE Commission's guide asks: "Select one".
  const role = answer.fill_in["Member / Director / Owner"];
  const pick = (r: string) => ({ text: r, bold: r === role, underline: r === role });
  doc.para(["I am a ", pick("Member"), " / ", pick("Director"), " / ", pick("Owner"), " (", { text: "Select one", bold: true }, ") of the following enterprise and am duly authorised to act on its behalf:"], 36, "2.", 8);
  doc.table(
    [125, WIDTH - 125],
    [
      ["Enterprise Name:", get("Enterprise Name")],
      ["Trading Name (If Applicable):", get("Trading Name")],
      ["Registration Number:", get("Registration Number")],
      ["Vat Number (If applicable)", get("Vat Number")],
      ["Enterprise Physical Address:", get("Enterprise Physical Address")],
      ["Type of Entity (CC, (Pty) Ltd, Sole Prop etc.):", get("Type of Entity")],
      ["Nature of Business:", get("Nature of Business")],
      ["Definition of “Black People”", BLACK_PEOPLE],
      ["Definition of “Black Designated Groups”", DESIGNATED],
    ],
    { bold: [0], minHeights: [0, 0, 0, 0, 42] },
  );
  doc.newPage();
  doc.para(["I hereby declare under Oath that:"], 36, "3.", 7);
  doc.para(["The Enterprise is ", pc("Black Owned %"), `% Black Owned using the flow-through principle ${ACT}`], 36, "•", 2);
  doc.para(["The Enterprise is ", pc("Black Female Owned %"), `% Black Female Owned ${ACT}`], 36, "•", 2);
  doc.para(["The Enterprise is ", pc("Black Designated Group Owned %"), `% Black Designated Group Owned ${ACT}`], 36, "•", 2);
  doc.para(["Black Designated Group Owned % Breakdown as per the definition stated above:"], 36, "•", 7);
  for (const k of ["Black Youth %", "Black Disabled %", "Black Unemployed %", "Black People living in Rural areas %", "Black Military Veterans %"]) doc.para([`${k} = `, pc(k), "%"], 70, "•", 4);
  doc.y += 6;
  // The accounts that were used are underlined; the guide asks for one basis.
  const used = answer.fill_in["Accounts used"];
  const basis = (t: string) => ({ text: t, bold: t === used, underline: t === used });
  doc.para(
    [
      "Based on the ", basis("Audited Financial Statements"), "/", basis("Financial Statements"), " and other information available on the latest financial year-end of ",
      { text: get("Financial year-end") || blank, bold: true },
      ` (DD/MM/YYYY), the annual Total Revenue was ${small ? "R10,000,000.00 (Ten Million Rands) or less" : "between R10,000,000.00 (Ten Million Rands) and R50,000,000.00 (Fifty Million Rands),"}`,
    ],
    36, "•", 3,
  );
  doc.para(["Please Confirm on the below table the B-BBEE Level Contributor, ", { text: "by ticking the applicable box.", bold: true }], 36, "•", 6);
  const tick = (level: number) => (answer.likely.level === level ? "X" : "");
  const rows = [
    ["100% Black Owned", "Level One (135% B-BBEE procurement recognition level)", tick(1)],
    ["At least 51% Black Owned", "Level Two (125% B-BBEE procurement recognition level)", tick(2)],
    ...(small ? [["Less than 51% Black Owned", "Level Four (100% B-BBEE procurement recognition level)", tick(4)]] : []),
  ];
  doc.table([130, WIDTH - 190, 60], rows, { bold: [2], centre: [2] });
  doc.y += 14;
  doc.para(["I know and understand the contents of this affidavit and I have no objection to take the prescribed oath and consider the oath binding on my conscience and on the Owners of the Enterprise which I represent in this matter."], 36, "4.", 8);
  doc.para(["The sworn affidavit will be valid for a period of 12 months from the date signed by commissioner."], 36, "5.", 30);
  doc.need(120);
  doc.at(300, doc.y, "Deponent Signature: ______________________");
  doc.at(300, doc.y + 26, "Date: ______________________");
  doc.line(MARGIN, doc.y + 56, MARGIN + 150, doc.y + 56);
  doc.at(MARGIN, doc.y + 60, "Commissioner of Oaths", { underline: true });
  doc.at(MARGIN, doc.y + 73, "Signature & stamp", { underline: true });
  doc.at(MARGIN, doc.y + 86, "Date:", { underline: true });
  return doc.bytes(title);
}

/** The file's name on the Stick's computer: the business's name, without anything a path could trip over. */
export function affidavitFileName(business: string, today: string): string {
  const safe = business.replace(/[^\p{L}\p{N} -]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "business";
  return `B-BBEE affidavit ${safe} ${today.slice(0, 4)} not signed.pdf`;
}
