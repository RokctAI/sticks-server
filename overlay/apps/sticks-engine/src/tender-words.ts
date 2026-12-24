// What a tender or grant is for, in words a person reads at a glance (Ray 2026-12-23, on Launcher's card that said only
// "PR00000016361"). The government's list puts the buyer's own reference where the name goes for about nine tenders in
// ten, and what the work is stands in the description, often in capitals behind "Appointment of a service provider to".
// Plain code, no model, and nothing is added: it picks, shortens and sets the case. The whole description stays on the
// ask as its summary.

// What a listing says before the work itself. Taken off one after the other, until none fits.
const WHO = "(?:service\\s+providers?|contractors?|suppliers?|bidders?|company|companies|firms?)(?:\\s*\\/\\s*[a-z]+)*";
const KIND_OF = "(?:(?:suitabl[ey]|qualified|experienced|competent|accredited|registered|reputable|professional|potential|prospective|interested|external|capable|and|or)[\\s,]+)*";
const PAPER = "(?:quotations?|quotes?|proposals?|bids?|tenders?|submissions?)(?:\\/s)?";
const LEAD_INS: RegExp[] = [
  // "SANPC/2026/018: ", "RFP: ", "Re-advertisement - "
  /^[a-z]+(?:[/-][a-z0-9]+)*[/-]\d[a-z0-9/-]*\s*:\s*/i,
  /^(?:re-?advert(?:isement|ised)?|rfq|rfp|rfb|rfi|eoi|tender|bid|quotation)\s*(?:[:–-]\s*|(?=for\s+the\s))/i,
  // "Request for potential service providers to submit a quotation to X for "
  new RegExp(`^(?:invitation|request|call)\\s+(?:for|to|of)\\s+${KIND_OF}${WHO}\\s+to\\s+(?:submit|provide|send)\\s+(?:an?\\s+)?${PAPER}(?:\\s+to\\s+.{1,60}?)?\\s+(?:for|to)\\s+`, "i"),
  // "Request for proposals (RFP) for ", "Invitation for expression of interest: "
  new RegExp(`^(?:invitation|request|call)\\s+(?:for|to)\\s+(?:an?\\s+|the\\s+)?(?:${PAPER}|expressions?\\s+of\\s+interest|information)(?:\\s*\\([^)]{1,12}\\))?\\s*(?:from\\s+${KIND_OF}${WHO}\\s*)?(?:(?:for|to|on|in)\\s+|[:–-]+\\s*)?`, "i"),
  new RegExp(`^(?:request|${PAPER})\\s+(?:for|to)\\s+(?=(?:the\\s+)?appoint)`, "i"),
  // "Appointment of a suitably qualified service provider to "; a panel stays, because that is what is wanted.
  new RegExp(`^(?:the\\s+)?(?:appointment\\s+of|to\\s+appoint|appoint)\\s+(?:an?\\s+|one\\s+|the\\s+)?${KIND_OF}${WHO}(?:\\s*\\([^)]{1,20}\\))?\\s+(?:to|for|who\\s+will|that\\s+will|that\\s+can|who\\s+can)\\s+(?:be\\s+appointed\\s+(?:to|for)\\s+)?`, "i"),
  /^(?:the\s+)?appointment\s+of\s+(?:an?\s+|the\s+)?/i,
  /^(?:the\s+)?(?:provision(?:ing)?|rendering)\s+(?:of|for)\s+(?:an?\s+|the\s+)?/i,
  /^(?:the|for\s+the|for)\s+/i,
];
/** "Call for Applications: ", "Apply Now: ", "CFPs: " before a grant's own name. */
const GRANT_LEAD_IN = /^(?:(?:open\s+)?(?:call|request)s?\s+for\s+[a-z ]{3,30}|apply\s+now|(?:cf|rf)[ap]s?)\s*:\s*(?=\S.{8})/i;
/** How long and how often: on the ask's own page, not in the name. */
const TAILS: RegExp[] = [
  /\s*,?\s*\(?\b(?:on\s+)?(?:an?\s+)?["“”'‘’]?as[\s-]+(?:and|&)[\s-]+when(?:[\s-]+(?:required|needed))?["“”'‘’]?(?:[\s-]+(?:required|needed))?(?:\s+basis)?\)?/gi,
  /\s*,?\s*\(?\b(?:for|over)\s+(?:an?\s+|the\s+)?(?:\w+\s+)?period\b.*$/i,
  /\s*,?\s*\bfor\s+(?:\w+\s+)?\(?\d{1,2}\)?\s+(?:months?|years?)\b.*$/i,
];

/** Kept in capitals when a description in capitals is set in small letters. Names of things a buyer writes, no more. */
const CAPITALS = new Set(
  "AC AI BBBEE CCTV CIDB CNC COIDA CRM CSD CT DC EIA EPC EPWP ERP ESG GIS GPS HDPE HIV HR HT HVAC ICT ID IP ISO IT KVA KV LAN LED LPG LV MRI MV MW NHBRC OEM PABX PC PLC PPE PVC QS RFID RO SABS SANS SAP SBD SCADA SCM SETA SEZ SHEQ SLA SMS TB TV UPS UPVC USA USB UV VAT VIP VPN WAN XRF".split(" "),
);
const PLACES = [
  "Johannesburg", "Pretoria", "Tshwane", "Ekurhuleni", "eThekwini", "Durban", "Cape Town", "East London", "Gqeberha", "Port Elizabeth", "Bloemfontein", "Mangaung", "Polokwane", "Mbombela",
  "Nelspruit", "Kimberley", "Mahikeng", "Rustenburg", "Pietermaritzburg", "Richards Bay", "George", "Soweto", "Sandton", "Midrand", "Centurion", "Musina", "Thohoyandou", "Vhembe", "Buffalo City",
  "Microsoft", "Oracle", "Cisco", "Eskom", "Transnet", "Telkom", "January", "February", "April", "June", "July", "August", "September", "October", "November", "December", "Eastern Cape", "Free State", "Gauteng", "KwaZulu-Natal", "Limpopo", "Mpumalanga", "North West", "Northern Cape", "Western Cape", "South African", "South Africa",
];
const NOT_NAMES = new Set("the of and for at in on to a an or as by with road street avenue drive floor building block office offices corner cnr park centre center site sites various national department municipality province district local all from unit house private bag box ground main north south east west".split(" "));

const MEASURES = new Set("km kg cm mm ml mg hr hrs dr mr mrs st nr ltd pty vs ft th nd rd".split(" "));

const words = (s: string) => s.match(/[A-Za-z][A-Za-z'’-]*/g) ?? [];

/** True when a title is a reference and not words: digits or slashes in it, and fewer than three words to read out. */
export function isReference(title: string): boolean {
  const real = title.split(/\s+/).filter((w) => /^[("']?[A-Za-z][a-zA-Z'’-]{2,}[,.;:)"']*$/.test(w));
  return !title.trim() || (real.length < 3 && /\d|[/_]/.test(title));
}

function shouting(s: string): boolean {
  const letters = s.replace(/[^A-Za-z]/g, "");
  return letters.length > 12 && letters.replace(/[^A-Z]/g, "").length / letters.length > 0.6;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Small letters for a text in capitals; short names of things, the buyer's own short name and places keep theirs. */
function calm(s: string, places: string, issuer: string, number: string): string {
  const keep = new Set(CAPITALS);
  const own = /^[A-Z]{3,6}(?![A-Za-z])/.exec(number)?.[0]; // "TETA26/…": the buyer's short name opens its reference
  if (own) keep.add(own);
  for (const m of `${issuer} ${s}`.matchAll(/\(([A-Z][A-Z&-]{1,9})\)/g)) if (words(m[1]!).length === 1) keep.add(m[1]!);
  const names = new Set(words(places).filter((w) => w.length > 3 && !NOT_NAMES.has(w.toLowerCase())).map((w) => w.toLowerCase()));
  let out = s.replace(/[A-Za-z][A-Za-z'’]*/g, (w, at: number) => {
    if (/\d/.test(s[at - 1] ?? "") || /\d/.test(s[at + w.length] ?? "")) return w; // 6GB, X5, 3SQ
    if (keep.has(w.toUpperCase())) return w.toUpperCase();
    const low = w.toLowerCase();
    return names.has(low) ? low[0]!.toUpperCase() + low.slice(1) : low;
  });
  // No vowel in it: letters read one by one (HV, NHLS), but for the few that are words or measures.
  out = out.replace(/\b[b-df-hj-np-tv-xz]{2,6}\b/g, (w) => (MEASURES.has(w) ? w : w.toUpperCase()));
  out = out.replace(/\b(dr|mr|mrs|st)\b(?=\.? [A-Za-z])/g, (w) => w[0]!.toUpperCase() + w.slice(1));
  for (const p of [issuer.replace(/\s*\([^)]*\)\s*$/, "").trim(), ...PLACES]) {
    if (p.length > 3) out = out.replace(new RegExp(`\\b${escape(p)}\\b`, "gi"), p);
  }
  return out;
}

const clipWords = (s: string, n: number) => {
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > n * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:–-]+$/, "")}…`;
};

/** The longest name an ask carries: three to four lines of a phone's card. */
export const WORK_TITLE_MAX = 120;

/** A description as a name: without the listing's lead-in, in small letters, one sentence, at most WORK_TITLE_MAX. */
export function workName(about: string, places = "", issuer = "", number = ""): string {
  let s = about.replace(/\[\d+\]/g, "").replace(/\s+/g, " ").trim();
  for (let again = true; again; ) {
    again = false;
    for (const lead of LEAD_INS) {
      const rest = s.replace(lead, "");
      if (rest !== s && words(rest).length >= 3) {
        s = rest;
        again = true;
      }
    }
  }
  s = (s.split(/(?<=[a-z\d)]{2}\.)\s+(?=[A-Z])|(?<=[A-Z)]{4}\.)\s+(?=[A-Z])/)[0] ?? s).replace(/[\s.;:,–-]+$/, "");
  for (const tail of TAILS) {
    const rest = s.replace(tail, "").replace(/[\s.;:,–-]+$/, "");
    if (words(rest).length >= 3) s = rest;
  }
  if (shouting(s)) s = calm(s, places, issuer, number);
  return clipWords(s ? s[0]!.toUpperCase() + s.slice(1) : "", WORK_TITLE_MAX);
}

/**
 * What the work is, and the reference to quote for it. A tender goes by its description, a grant by its own name. The
 * name is empty when the listing says nothing about the work.
 */
export function workTitle(m: { kind: string; title: string; reference: string; about: string; places: string; issuer: string }): { title: string; number: string } {
  // "ocds-9t57fa-182158" is the list's own filing key; nobody quotes it to a buyer.
  const reference = /^[a-z]+-(?:[a-z0-9]+-)?[0-9a-f]{6,}$/.test(m.reference) ? "" : m.reference;
  const coded = isReference(m.title);
  const number = coded && m.title ? m.title : reference;
  const named = coded || m.title === reference ? "" : clipWords(m.title, WORK_TITLE_MAX);
  if (m.kind === "grant" && named) return { title: named.replace(GRANT_LEAD_IN, ""), number };
  const about = words(m.about).length >= 3 ? workName(m.about, m.places, m.issuer, number) : m.about;
  return { title: isReference(about) ? named : about, number };
}
