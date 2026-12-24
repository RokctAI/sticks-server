// Person names for the Sticks the server makes itself (Ray 2026-12-13: "reliability engineer is a role but here it's a
// name"). A server-made Stick gets a real person's name that fits its gender, picked at random for the company's
// country (South Africa mixes English and African names). The description is the role, then the purpose on a second
// line; the app shows both under the name. Gender is a coin toss and is written as pronouns at the end of the description:
// the team list sends no instructions, so pronouns there never reached the app and it tossed a coin of its own (Ray
// 2026-12-24: "so why you made female stick named ethan?"). stick-genders.ts puts right the Sticks made before.
import type { SqlQuery } from "./plugin-draft-store.js";

export type Gender = "man" | "woman";

const NAMES: Record<string, Record<Gender, string[]>> = {
  ZA: {
    man: ["Thabo", "Sipho", "Lwazi", "Tshilidzi", "Kagiso", "Mandla", "Rendani", "Bongani", "Daniel", "James", "Michael", "Ryan", "Liam", "Pieter", "Ethan", "Lucas"],
    woman: ["Naledi", "Lerato", "Zanele", "Thandeka", "Mpho", "Ndivhuwo", "Palesa", "Ayanda", "Sarah", "Emma", "Grace", "Olivia", "Chloe", "Megan", "Hannah", "Jessica"],
  },
  US: {
    man: ["James", "Michael", "Daniel", "Ethan", "Noah", "Lucas", "Ryan", "Owen", "Caleb", "Marcus"],
    woman: ["Emma", "Olivia", "Sarah", "Grace", "Chloe", "Hannah", "Maya", "Ava", "Nora", "Zoe"],
  },
};

const OURS = new Map<string, Gender>(
  Object.values(NAMES).flatMap((byGender) => (["man", "woman"] as const).flatMap((g) => byGender[g].map((n) => [n, g] as const))),
);

/** Every name we give, with its gender: one list for the test. */
export const ourNames = (): Array<{ country: string; gender: Gender; name: string }> =>
  Object.entries(NAMES).flatMap(([country, byGender]) =>
    (["man", "woman"] as const).flatMap((gender) => byGender[gender].map((name) => ({ country, gender, name }))),
  );

/** The gender of a name from our own lists; undefined for any other name, which is never guessed at. */
export const genderOfOurName = (name: string | null | undefined): Gender | undefined => OURS.get((name ?? "").trim());

/** A random name for `country` (ISO code; unknown countries use South Africa's list) and gender. */
export function personName(country: string | null | undefined, gender: Gender, rand: () => number = Math.random): string {
  const list = (NAMES[(country ?? "").toUpperCase()] ?? NAMES.ZA!)[gender];
  return list[Math.floor(rand() * list.length) % list.length] ?? list[0]!;
}

export function randomGender(rand: () => number = Math.random): Gender {
  return rand() < 0.5 ? "man" : "woman";
}

/** The pronouns the app and the website draw a Stick by. */
export function pronouns(gender: Gender): string {
  return gender === "man" ? "(He/him)" : "(She/her)";
}

/** The gender a text's pronouns give; undefined when it names none, or both. */
export function genderIn(text: string | null | undefined): Gender | undefined {
  const he = /\bhe\s*\/\s*him\b/i.test(text ?? "");
  const she = /\bshe\s*\/\s*her\b/i.test(text ?? "");
  return he === she ? undefined : he ? "man" : "woman";
}

/** A fresh name, and a description (role, purpose, pronouns) for a server-made Stick. */
export function namedStick(role: string, purpose: string, instructions: string, country: string | null = "ZA", rand: () => number = Math.random) {
  const gender = randomGender(rand);
  return { name: personName(country, gender, rand), description: `${role}\n${purpose} ${pronouns(gender)}`, instructions };
}

/** Renames a Stick still called by its role (made before names): it gets a person's name and the role becomes its
 * description. A Stick someone already renamed is left alone. */
export async function renameRoleNamedStick(query: SqlQuery, id: string, role: string, purpose: string, now: Date, country: string | null = "ZA"): Promise<void> {
  const s = namedStick(role, purpose, "", country);
  await query(`UPDATE bots SET name = $2, description = $3, "updatedAt" = $4 WHERE id = $1 AND name = $5`, [id, s.name, s.description, now, role]);
}
