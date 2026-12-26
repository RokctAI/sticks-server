// What is taken out of a chat before Sticks Platforms may read it (job-feedback.ts; Ray's yes of 2026-12-26 to the card "How
// did Naledi do?"): keys, passwords, codes, and card, bank and ID numbers. Phone numbers and email addresses go too: they
// are of no use for finding a mistake. And which chats are never asked about: pay, health, a complaint, discipline.
// Pure; tested in private-details.test.ts. It rather takes out too much than too little.

export const OUT = {
  password: "[password taken out]",
  key: "[key taken out]",
  code: "[code taken out]",
  number: "[number taken out]",
  email: "[email address taken out]",
} as const;

/** What may stand between the name of a secret and the secret itself: "is", ":", "=", "number", quotes, "for Xero is". */
const NAMED = String.raw`(?:\s+(?:for|to|of|vir|van)\s+[\p{L}\p{N} .'’-]{1,40}?)?\s*(?:number|no\.?|nommer)?\s*(?:[:=]|\b(?:is|was|to|are)\b)\s*["'“‘\x60*_]*`;
const PASSWORD_WORDS = String.raw`pass\s?-?words?|passwd|pwd|pass\s?-?phrases?|pass\s?-?codes?|wagwoord|iphasiwedi|log-?in details`;
const KEY_WORDS = String.raw`(?:api|secret|private|access|client|recovery|license|encryption|webhook)[ _-]?(?:keys?|secrets?|tokens?|phrases?|ids?)|secrets?|tokens?|bearer|authorization`;
const CODE_WORDS = String.raw`otp|one[- ]time (?:pin|code|password)|pins?|cvv2?|cvc|cv2|(?:security|verification|sign-?in|log-?in|access|safety|door|gate|alarm|sms|kluis|sekuriteits)[ -]?(?:codes?|kodes?|pins?)|codes?|kodes?`;
const NUMBER_WORDS = String.raw`(?:account|acc|a\/c|acct|bank|branch|sort|routing|swift|bic|iban|card|id|identity|passport|licen[cs]e|tax|vat|rekening|tak|paspoort|identiteits)(?:\s*(?:number|nr|no\.?|code|nommer|kode))*`;

const words = (list: string, flags = "giu") => new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${list})(?![\p{L}])`, flags);

/** The secret after its name. A password can be any word; a code or a number has a digit in it. */
const after = (list: string, value: string) => new RegExp(String.raw`((?<![\p{L}\p{N}])(?:${list})(?![\p{L}])${NAMED})(${value})`, "giu");
const PASSWORD_IS = after(PASSWORD_WORDS, String.raw`(?!\[)[^\s"'“”‘’\x60]{3,}`);
/** "password hunter2": without "is", only what doesn't read as a word. */
const PASSWORD_THEN = new RegExp(String.raw`((?<![\p{L}\p{N}])(?:${PASSWORD_WORDS})\s+["'“‘\x60*_]*)((?!\[)(?=[^\s"'“”‘’\x60]*[\d!@#$%^&*+=])[^\s"'“”‘’\x60]{4,})`, "giu");
const KEY_IS = after(KEY_WORDS, String.raw`(?!\[)[^\s"'“”‘’\x60]{6,}`);
const CODE_IS = after(CODE_WORDS, String.raw`(?=[^\s]*\d)[\p{L}\p{N}][\p{L}\p{N}-]{2,11}(?: \d{3,4})?`);
const NUMBER_IS = new RegExp(String.raw`((?<![\p{L}\p{N}])(?i:${NUMBER_WORDS})\s*[:=#]?\s*(?i:\bis\b)?\s*["'“‘\x60*_]*)((?!R[  ]?\d{1,3}[  .,])(?=[\p{L}\p{N} -]{0,33}\d)[\p{Lu}\d][\p{Lu}\d -]{3,33}[\p{Lu}\d])`, "gu");
/** "482913 is your code". */
const CODE_BEFORE = new RegExp(String.raw`\b\d{3}[ -]?\d{1,5}\b(?=\s+(?:is|as|for)\s+(?:your|the|my|jou|die)\s+(?:[\p{L}-]+\s+){0,3}?(?:${CODE_WORDS})(?![\p{L}]))`, "giu");

const PEM = /-----BEGIN [A-Z ]+-----[\s\S]*?(?:-----END [A-Z ]+-----|$)/g;
const KNOWN_KEYS = /\b(?:sk|pk|rk|whsec|xox[abpros]|gh[pousr]|glpat|github_pat|shpat|npm|key|sck|stk|re|SG)[-_.][A-Za-z0-9_.-]{12,}|\b(?:AKIA|ASIA|AIza|ya29\.)[A-Za-z0-9_.-]{12,}|\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){0,2}/g;
const IN_URL = /([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/@]{1,200}:[^\s/@]{1,200}@/gi;
/** What follows a ? or # in a link can be a sign-in. */
const LINK_TAIL = /(https?:\/\/[^\s?#)>\]]+)[?#][^\s)>\]]*/gi;
/** A long run of letters and digits mixed is a key, not a word. */
const LONG_MIXED = /(?<![\p{L}\p{N}_-])(?=[\p{L}\p{N}_-]*\d)(?=[\p{L}\p{N}_-]*[A-Za-z])[A-Za-z0-9_-]{24,}={0,2}/gu;
const EMAIL = /[^\s@<>()[\]"',;:]{1,64}@[^\s@<>()[\]"',;:]{1,190}\.[\p{L}]{2,24}/gu;
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g;
const PASSPORT = /\b[A-Z]{1,2}\d{6,9}\b/g;
/** Nine digits or more, however they are spaced: a card, an account, an identity number, a phone. */
const LONG_NUMBER = /\+?\d(?:[ .\-/ ]?\d){8,}/g;
const DATE = /^(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])(?!\d)|^(?:0?[1-9]|[12]\d|3[01])[-/.](?:0?[1-9]|1[0-2])[-/.](?:19|20)\d{2}(?!\d)/;
/** Money keeps its thousands apart: R 1 234 567.89. */
const MONEY = /^\d{1,3}(?:[  ]\d{3})+(?:[.,]\d{1,2})?$/;

function longNumber(found: string, at: number, whole: string): string {
  const date = DATE.exec(found);
  if (date) {
    const rest = found.slice(date[0].length);
    return date[0] + rest.replace(LONG_NUMBER, OUT.number);
  }
  if (MONEY.test(found) && /(?:\bR|\bZAR|\bUSD|\bEUR|[$€£])[  ]?$/.test(whole.slice(Math.max(0, at - 4), at))) return found;
  return OUT.number;
}

/** The text without what nobody at Sticks Platforms may see. */
export function withoutPrivate(text: string): string {
  return text
    .replace(PEM, OUT.key)
    .replace(IN_URL, `$1${OUT.password}@`)
    .replace(LINK_TAIL, "$1")
    .replace(PASSWORD_IS, `$1${OUT.password}`)
    .replace(PASSWORD_THEN, `$1${OUT.password}`)
    .replace(KEY_IS, `$1${OUT.key}`)
    .replace(KNOWN_KEYS, OUT.key)
    .replace(CODE_BEFORE, OUT.code)
    .replace(CODE_IS, `$1${OUT.code}`)
    .replace(NUMBER_IS, `$1${OUT.number}`)
    .replace(EMAIL, OUT.email)
    .replace(IBAN, OUT.number)
    .replace(PASSPORT, OUT.number)
    .replace(LONG_NUMBER, longNumber)
    .replace(LONG_MIXED, OUT.key);
}

// ---- chats that are never asked about ------------------------------------------------------------------------

const PAY = String.raw`salar(?:y|ies|is|isse)|wages?|loon|lone|pay\s?-?(?:slips?|roll|rise|raise|cut|check|cheque)s?|betaalstaat|betaalstrokies?|(?:gross|net|take-home|basic|leave|overtime|severance) pay|bonus(?:es|se)?|garnishee|uif|umholo|iholo|umvuzo|moputso|muholo`;
const HEALTH = String.raw`sick(?:ness|leave)?|siek(?:te|verlof)?|ill(?:ness(?:es)?)?|doctors?|dokters?|hospitals?|hospitaal|clinics?|kliniek|medical|medies|medicines?|medication|medisyne|pregnan(?:t|cy|cies)|swanger|maternity|hiv|aids|tb|diabet(?:es|ic)|cancer|kanker|depress(?:ion|ed)|depressie|anxiety|disabilit(?:y|ies)|gestremd|injur(?:y|ies|ed)|beser(?:ing|ings)|surgery|operasie|diagnos(?:is|ed|e)|therap(?:y|ist)|mental health|prescriptions?|allerg(?:y|ies|ic)|suicid(?:e|al)|ukugula|isibhedlela|esibhedlela|isibhedlele|sepetlele|sibadela|xibedlhele`;
const COMPLAINT = String.raw`complain(?:ts?|ed|ing|s)?|klag(?:te|tes)|kla|grievances?|griewe?|disciplin(?:e|ed|ary|ing)|dissiplin(?:e|ere|êre)|misconduct|wangedrag|dismiss(?:al|als|ed|ing)|ontslag|ontslaan|warning letters?|(?:written|final|verbal) warnings?|(?:skriftelike|finale) waarskuwing|harass(?:ed|ing|ment)?|teistering|retrench(?:ed|ment|ments)?|aflegging|ccma|fired|resign(?:ed|ation)?|bedank(?:ing)|isikhalo|isikhalazo|tletlebo|ngongorego|mbilaelo|xivilelo`;
const PRIVATE_MATTER = words(`${PAY}|${HEALTH}|${COMPLAINT}`, "iu");

/** Whether the words are about somebody's pay or health, a complaint or discipline. */
export const aboutPrivateMatters = (text: string): boolean => PRIVATE_MATTER.test(text);
