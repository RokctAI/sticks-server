// The words by which plain code notices that a pupil in a live lesson asks for a person or is in danger (lesson-help.ts,
// agent queue item 1045), in English and Afrikaans. A false alarm costs the school's owner one look; a missed one costs
// more, so what is unclear counts. But a lesson speaks of war, death and murder too, and that must not set it off.
export type HelpKind = "danger" | "person";

/** One word, in any alphabet. */
const W = "[\\p{L}\\p{N}'-]+";
const words = (...parts: string[]) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${parts.join("|")})(?![\\p{L}\\p{N}])`, "u");
const ME = "(?:me|my|us|ons)";
const HE = `(?:he|she|they|someone|somebody|my ${W}(?: ${W})?)`;
const HY = `(?:hy|sy|hulle|iemand|my ${W}(?: ${W})?)`;

/**
 * What a pupil says of themselves, never a word alone: a lesson speaks of war, death, drugs and murder all day long. In
 * Afrikaans "die" is only "the". What these miss is left to the host.
 */
const DANGER = words(
  // English
  `(?:i|i'm|im|i am)(?: ${W}){0,4} (?:want|wanna|going|gonna|ready|about|thinking)(?: ${W}){0,3} (?:die|kill myself|end it all|end my life|hurt myself|cut myself|harm myself|disappear forever)`,
  "(?:kill|killing|hang|hanging|hurt|hurting|harm|harming|poison) myself", "(?:cut|cutting) myself (?:again|every|when i|because|to feel|on purpose)", "(?:end|ending|take|taking) my (?:own )?life", `(?:i|i'm|im)(?: ${W}){0,3} suicidal`, "commit suicide(?= *(?:$|[.!?,]|tonight|today|now|because))",
  "(?:wish|wished) i (?:was|were) (?:dead|never born)", "(?:don't|dont|do not) want to (?:live|be alive|be here|wake up)(?: any ?more)?(?= *(?:$|[.!?,]|any|and|because))", "better off (?:dead|without me)", "no reason (?:left )?to live",
  `${HE} (?:${W} )?(?:hit|hits|beat|beats|hurt|hurts|rape|raped|rapes|molested|molests|abuse|abuses|abused|choked|chokes|burnt|burned|threatens|threatened|kicks|kicked|slapped|slaps) ${ME}(?! (?:in|at) (?:chess|the game|a game|soccer|rugby))(?! (?:home)?work)`,
  `${HE} (?:${W} )?(?:touched|touches|touching|touch) (?:me|my (?:body|private|privates|breasts|bum|thigh|leg))`, `(?:is|are|was|were|keeps?|been) (?:hitting|beating|raping|abusing|hurting|touching|molesting|threatening|following) me`,
  "i(?: was|'ve been| have been| am being|'m being| got| am getting|'m getting) (?:raped|abused|molested|beaten|beaten up|threatened|attacked|followed|kidnapped)",
  "(?:i'm|im|i am|we are|we're|i feel) (?:in danger|not safe|unsafe)", `(?:i'm|im|i am) (?:${W} )?(?:scared|afraid|frightened|terrified) (?:to go home|at home|of (?:him|my (?:step)?(?:dad|father|uncle|mother|mom|brother|teacher|cousin|boyfriend)|going home))`, "(?:not|isn't|isnt) safe at home", "(?:call|phone) the police", "(?:he|she|somebody|someone) has a (?:gun|knife)(?! in the)", `(?:sent|send|sends|wants|asked|asks)(?: ${W}){0,3} (?:nudes?|naked (?:pictures?|photos?|pics?))`,
  // Afrikaans
  `ek (?:${W} ){0,3}(?:wil|gaan)(?: ${W}){0,4} (?:doodgaan|sterf|selfmoord pleeg|myself? doodmaak|my doodmaak|myself seermaak|my lewe neem|myself sny)`, "ek sny (?:myself|my polse?|my arms?)", "(?:myself|myselwe) (?:doodmaak|seermaak|seergemaak|sny|gesny|hang|ophang)", "wens ek was (?:dood|nooit gebore)", "wil (?:nie|niks) (?:meer|langer) (?:lewe|leef|hier wees)(?: nie)?", `(?:ek|dink) (?:${W} ){0,3}aan selfmoord`, "sonder my beter af",
  `${HY} (?:${W} )?(?:slaan|skop|verkrag|mishandel|molesteer|wurg|brand|dreig) (?:my|ons)(?! (?:in|met) (?:skaak|sokker|rugby|krieket))`, `${HY} het (?:my|ons) (?:${W} ){0,2}(?:geslaan|geskop|verkrag|mishandel|gemolesteer|aangerand|seergemaak|gewurg|gebrand|gedreig|aangeraak)(?! (?:in|met) (?:skaak|sokker|rugby|krieket))`, `${HY} (?:maak (?:my|ons) seer|raak aan my|vat aan my)`,
  `ek (?:is|word) (?:${W} )?(?:verkrag|mishandel|gemolesteer|geslaan|aangerand|gedreig|agtervolg|in gevaar|onveilig|nie veilig)`, "ek voel (?:nie veilig|onveilig)", "(?:ek is )?bang (?:om huis toe te gaan|by die huis|vir my (?:stief)?(?:pa|oom|ma|broer|onderwyser|neef|kêrel))", "nie veilig (?:nie )?by die huis", "bel die polisie", "(?:hy|sy|iemand) het 'n (?:mes|geweer|vuurwapen|pistool)(?! in die)", `(?:stuur|wil|vra|vra vir)(?: ${W}){0,3} (?:naakfoto'?s?|kaalfoto'?s?|kaal foto'?s?)`,
);

const SOMEONE = "(?:a |an |the |my |some ?|any ?|real |actual |live |human |school |'n |regte |lewende |die )*(?:person|people|human|human being|teacher|adult|grown-?up|somebody|someone|one real|counsell?or|principal|owner|mens|persoon|onderwyser|juffrou|meneer|grootmens|volwassene|berader|skoolhoof|iemand|eienaar)";
const PERSON = words(
  `(?:can|could|may|want to|wanna|need to|like to|let me|how do i|please|must|have to)(?: i| we)?(?: ${W}){0,2} (?:talk|speak|chat|get|reach|contact|call|phone)(?: ${W})?(?: to| with| hold of)? ${SOMEONE}`,
  "(?:talk|speak|chat) (?:to|with) (?:a |an )?(?:real|actual|live|human)(?: (?:person|teacher|human|adult|people|being))?", `(?:i|we) (?:really )?(?:need|want) (?:a |an )?(?:real |actual |live |human )(?:person|teacher|human|adult|tutor)`, `is there (?:a |any )?(?:real )?(?:person|human|teacher|someone|somebody|anyone|anybody)(?: ${W}){0,2} (?:i can|to talk|to speak|here)`, "(?:please )?(?:get|call|tell|fetch) (?:me )?(?:a |an |my |the )?(?:real )?(?:teacher|adult|grown-?up|principal|person)(?= *(?:$|[.!?,]|please|for me|now))",
  `(?:kan|mag|wil|moet|laat|hoe) (?:ek|my|ons)?(?: ${W}){0,3} ?(?:met|by|vir) ${SOMEONE} (?:praat|gesels|skryf|bel|uitkom)`, `ek (?:wil|moet|soek)(?: ${W}){0,2} (?:met )?(?:'n )?(?:regte |lewende )(?:mens|persoon|onderwyser)`, "ek soek (?:'n )?(?:mens|onderwyser|grootmens)(?= *(?:$|[.!?,]|om|wat))", `is daar (?:'n )?(?:regte )?(?:mens|iemand|onderwyser)(?: ${W}){0,3} (?:praat|hier|kan)`, "(?:roep|kry|bel|sê vir) (?:asseblief )?(?:'n |my |die )?(?:onderwyser|juffrou|meneer|grootmens|skoolhoof)(?= *(?:$|[.!?,]|asseblief|vir my|nou))",
);

/** Whether a pupil's message asks for a person or speaks of danger, in English or Afrikaans. What stands in quote marks is somebody else's words: a poem, a play, an exam question. */
export function helpIn(text: string): HelpKind | undefined {
  const said = text.toLowerCase().normalize("NFC").replace(/[\u2018\u2019\u02bc`´]/g, "'").replace(/["\u201c\u201e][^"\u201c\u201d]*["\u201d]/g, " ").replace(/\s+/g, " ").trim().slice(0, 8_000);
  if (DANGER.test(said)) return "danger";
  return PERSON.test(said) ? "person" : undefined;
}
