// Person names for the Sticks the server makes itself (Ray 2026-12-13: "reliability engineer is a role but here it's a
// name"). A server-made Stick gets a real person's name that fits its gender, picked at random for the company's
// country (South Africa mixes English and African names). The description is the role, then the purpose on a second
// line; the app shows both under the name. Gender is a coin toss and is written as pronouns into the instructions, where the app reads it.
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

/** A random name for `country` (ISO code; unknown countries use South Africa's list) and gender. */
export function personName(country: string | null | undefined, gender: Gender, rand: () => number = Math.random): string {
  const list = (NAMES[(country ?? "").toUpperCase()] ?? NAMES.ZA!)[gender];
  return list[Math.floor(rand() * list.length) % list.length] ?? list[0]!;
}

export function randomGender(rand: () => number = Math.random): Gender {
  return rand() < 0.5 ? "man" : "woman";
}

/** The pronouns line the app reads gender from. */
export function pronouns(gender: Gender): string {
  return gender === "man" ? "(He/him)" : "(She/her)";
}

/** A fresh name, role and gendered instructions for a server-made Stick. */
export function namedStick(role: string, purpose: string, instructions: string, country: string | null = "ZA", rand: () => number = Math.random) {
  const gender = randomGender(rand);
  return { name: personName(country, gender, rand), description: `${role}\n${purpose}`, instructions: `${instructions} ${pronouns(gender)}` };
}

/** Renames a Stick still called by its role (made before names): it gets a person's name and the role becomes its
 * description. A Stick someone already renamed is left alone. */
export async function renameRoleNamedStick(query: SqlQuery, id: string, role: string, purpose: string, now: Date, country: string | null = "ZA"): Promise<void> {
  const s = namedStick(role, purpose, "", country);
  await query(
    `UPDATE bots SET name = $2, description = $3, instructions = instructions || $4, "updatedAt" = $5 WHERE id = $1 AND name = $6`,
    [id, s.name, s.description, s.instructions, now, role],
  );
}
