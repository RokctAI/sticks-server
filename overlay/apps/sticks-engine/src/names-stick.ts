// The Names Stick (Ray 2026-12-24: "Can't a stick say call it a names stick it's stateless it get created when list is
// almost take and it adds more and get destroyed"). When a country's list of free names runs low, one is made, it adds
// names, and it is gone: it is no row among the Sticks, so nobody sees it, and it has no chat and no memory. It costs one
// to three short questions to the cheapest model, on the platform's own key, never a business's credits.
//
// It isn't told which names there are (Ray 2026-12-24: "Do we have to give it existing ones or platform just not add names
// it gave us that already exist?"): each question asks for another corner (a language, some first letters) and plain code
// drops what we have. It gives a name with one gender and never says "both"; when it gives the same name for the other
// gender in another round, the list makes it a name for both (addNames).
import type { SqlQuery } from "./plugin-draft-store.js";
import { addNames, freeNames, type ListedName } from "./stick-names.js";
import { stripSwearing } from "./swear-filter.js";

/** Fewer free names than this for a man or for a woman, and a Names Stick is made. */
export const FEW_NAMES = 10;
/** It goes on until there are this many, for each. */
export const ENOUGH_NAMES = 40;
/** The most questions one Names Stick asks. */
export const NAMES_ROUNDS = 3;
/** After one that couldn't fill the list, the next is made this much later. */
export const NAMES_REST_MS = 60 * 60_000;
export const NAMES_TOKENS = 700;

const PLACES: Record<string, { people: string; from: string[] }> = {
  ZA: {
    people: "South Africa",
    from: ["isiZulu", "isiXhosa", "Sesotho", "Setswana", "Sepedi", "Xitsonga", "Tshivenda", "siSwati", "isiNdebele", "Afrikaans", "English", "Indian South African"],
  },
  US: { people: "the United States", from: ["English", "Spanish", "Irish", "Italian", "French", "African American", "Hebrew", "Greek"] },
};
const LETTERS = ["A to E", "F to K", "L to N", "O to S", "T to Z"];

export function namesQuestion(country: string, from: string, letters: string): string {
  return [
    `Give first names that people in ${PLACES[country]!.people} really have: ${from} names that start with ${letters}. Up to 20 for men and up to 20 for women.`,
    "One name on each line: the name, a comma, then man or woman. Like this: Anna, woman",
    'Every line says man or woman, one of the two, never both. When a name fits both, choose one.',
    "One word for each name, plain letters A to Z. No surname, job, title, brand, place, god or famous person's nickname, and nothing that is rude or an insult in any language of the country.",
    "Only the lines, no other text.",
  ].join("\n");
}

/** Rude in one of the country's languages, an insult, somebody nobody is called after, or not a person's name here. */
const NEVER = new Set(
  ("masepa msunu nyoko voetsek mampara moffie hotnot coolie kaffir satan lucifer hitler jesus allah god " +
    "man woman name none unknown example sticks stick bot admin support owner system pulsar claude gemini alexa siri").split(" "),
);

/** The names in an answer that can go on the list. A line without one clear gender is dropped, and so is a name the same
 * answer gives for both. Pure; tested. */
export function namesIn(answer: string): ListedName[] {
  const found = new Map<string, ListedName | null>();
  for (const line of answer.split("\n")) {
    const m = /^\s*(?:[-*•]\s*|\d{1,3}[.)]\s*)?([A-Za-z]{3,14})\s*[,;:|-]\s*(man|woman)\s*\.?\s*$/i.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    if (NEVER.has(key) || stripSwearing(key) !== key) continue;
    const gender = m[2]!.toLowerCase() as ListedName["gender"];
    const before = found.get(key);
    if (before === undefined) found.set(key, { name: key[0]!.toUpperCase() + key.slice(1), gender });
    else if (before?.gender !== gender) found.set(key, null);
  }
  return [...found.values()].filter((n): n is ListedName => n !== null);
}

type Ask = (prompt: string) => Promise<string>;
type Log = (msg: string, fields: Record<string, unknown>) => void;

/** One Names Stick, from its making to its end; answers how many names it added. */
export async function namesStick(query: SqlQuery, ask: Ask, country: string, rand: () => number = Math.random): Promise<number> {
  const any = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length) % list.length]!;
  const asked = new Set<string>();
  let added = 0;
  for (let round = 0; round < NAMES_ROUNDS; round += 1) {
    const free = await freeNames(query, country);
    if (Math.min(free.man, free.woman) >= ENOUGH_NAMES) break;
    let question = namesQuestion(country, any(PLACES[country]!.from), any(LETTERS));
    for (let i = 0; i < 5 && asked.has(question); i += 1) question = namesQuestion(country, any(PLACES[country]!.from), any(LETTERS));
    asked.add(question);
    added += await addNames(query, country, namesIn(await ask(question)));
  }
  return added;
}

/** Looks whether a list runs low and makes a Names Stick for it. One look at a time; a failure never reaches a caller. */
export function namesKeeper(query: SqlQuery, ask: Ask, log: Log, rand: () => number = Math.random): (now?: Date) => Promise<void> {
  const rest = new Map<string, number>();
  let looking = false;
  return async (now = new Date()) => {
    if (looking) return;
    looking = true;
    try {
      for (const country of Object.keys(PLACES)) {
        if ((rest.get(country) ?? 0) > now.getTime()) continue;
        const free = await freeNames(query, country);
        if (Math.min(free.man, free.woman) >= FEW_NAMES) continue;
        try {
          const added = await namesStick(query, ask, country, rand);
          const left = await freeNames(query, country);
          log("names stick", { country, added, free: left });
          if (Math.min(left.man, left.woman) < FEW_NAMES) rest.set(country, now.getTime() + NAMES_REST_MS);
        } catch (error) {
          rest.set(country, now.getTime() + NAMES_REST_MS);
          log("names stick failed", { country, error: String(error) });
        }
      }
    } finally {
      looking = false;
    }
  };
}
