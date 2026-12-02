// Outgoing swear filter (calm replies, step 3; docs/upset-owner-plan.md slice 4). A Stick's words that leave for a
// customer (or another Stick) have swear words stripped. The owner's own text is never passed through here:
// we never change, block or scold what a person types. Whole words only, so "class" or "Scunthorpe" stay as they are.
const WORDS = [
  "fuck", "fucks", "fucked", "fucker", "fuckers", "fucking", "fuckin", "motherfucker", "motherfuckers", "motherfucking",
  "shit", "shits", "shitty", "shitting", "bullshit", "horseshit",
  "bitch", "bitches", "bitching", "bastard", "bastards",
  "asshole", "assholes", "arsehole", "arseholes", "dickhead", "dickheads",
  "cunt", "cunts", "twat", "twats", "wanker", "wankers", "bollocks",
  "crap", "crappy", "damn", "dammit", "goddamn", "goddamnit", "piss", "pissed", "prick", "pricks",
  "wtf", "stfu", "fml",
  // South African
  "poes", "doos", "kak", "fokken", "fok", "naai", "moer", "jou ma se poes",
];

// Longest first so a phrase wins over its own words; letters may be masked (f*ck, sh!t).
const PATTERN = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${[...WORDS].sort((a, b) => b.length - a.length).map(w => w.split("").map(ch => (ch === " " ? "\\s+" : /[aeiou]/.test(ch) ? `[${ch}*!@#$1]` : ch)).join("")).join("|")})(?![\\p{L}\\p{N}])`,
  "giu",
);

/** The text with swear words taken out and spacing tidied. Anything else is returned unchanged. */
export function stripSwearing(text: string): string {
  if (!PATTERN.test(text)) return text;
  PATTERN.lastIndex = 0;
  return text
    .replace(PATTERN, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([,.!?;:])/g, "$1")
    .replace(/([,;:])(?:\s*[,;:])+/g, "$1")
    .replace(/^[ \t]+|[ \t]+$/gm, "");
}

/** Strips swearing from the named string fields of an outgoing payload, in place, and returns it. */
export function cleanOutgoing<T extends Record<string, unknown>>(payload: T, fields: readonly string[]): T {
  for (const f of fields) {
    const v = payload[f];
    if (typeof v === "string") (payload as Record<string, unknown>)[f] = stripSwearing(v);
  }
  return payload;
}
