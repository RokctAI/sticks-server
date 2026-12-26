// Person names for the Sticks the server makes itself (Ray 2026-12-13: "reliability engineer is a role but here it's a
// name"). A server-made Stick gets a real person's name (South Africa mixes English and African names). The description
// is the role, then the purpose on a second line; the app shows both under the name. Gender is a coin toss and is written
// as pronouns at the end of the description: the team list sends no instructions, so pronouns there never reached the app
// and it tossed a coin of its own (Ray 2026-12-24: "so why you made female stick named ethan?"). stick-genders.ts puts
// right the Sticks made before.
//
// No two Sticks share a name, in any business (Ray 2026-12-24: "Can a stick pick a new name that no business has a stick
// of the same name?"). The names stand in sticks_names, and a new Stick takes one that no Stick anywhere has. A name a
// person typed is theirs: it is always allowed and never changed, it only stops being given to others. When the list runs
// low the Names Stick adds more (names-stick.ts).
//
// A name can fit a man and a woman (Ray 2026-12-24: "A name can be in both sides"), so a name never says what a Stick is.
// A Stick is always a man or a woman, by the pronouns in its own description, never both.
import { LOCALE_TABLE_SQL } from "./company-locale.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

export type Gender = "man" | "woman";

/** The names the list starts with; the Names Stick adds to them in sticks_names. */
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

/** The names the list starts with, one line each. */
export const ourNames = (): Array<{ country: string; gender: Gender; name: string }> =>
  Object.entries(NAMES).flatMap(([country, byGender]) =>
    (["man", "woman"] as const).flatMap((gender) => byGender[gender].map((name) => ({ country, gender, name }))),
  );

/** Without the database only: a random name for `country` (ISO code; unknown countries use South Africa's list) and gender. */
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

/** The text with its pronouns taken out, one or more. */
export function withoutPronouns(text: string | null | undefined): string {
  const one = String.raw`(?:he\s*/\s*him|she\s*/\s*her)`;
  return (text ?? "")
    .replace(new RegExp(String.raw`[ \t]*\(\s*${one}(?:\s*(?:,|/|\||&|or|and)\s*${one})*\s*\)`, "gi"), "")
    .replace(new RegExp(String.raw`[ \t]*\b${one}(?:\s*(?:,|/|\||&|or|and)\s*${one})*\b`, "gi"), "")
    .trim();
}

/** A description that says one gender and no other. */
export const describedAs = (description: string | null | undefined, gender: Gender): string => `${withoutPronouns(description)} ${pronouns(gender)}`.trim();

// `key` is the name in small letters, so a name is one row whatever the country and stands there once with its genders.
export const NAMES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_names (
  key text PRIMARY KEY,
  name text NOT NULL,
  man boolean NOT NULL DEFAULT false,
  woman boolean NOT NULL DEFAULT false,
  countries text[] NOT NULL DEFAULT '{}',
  given_at timestamptz
)`;

export type ListedName = { name: string; gender: Gender };

/**
 * Adds names to a country's list; answers how many are new there. One that is listed for the other gender now fits both:
 * the one who gives names never says "both", the list works it out (Ray 2026-12-24). The same name and gender again
 * changes nothing.
 */
export async function addNames(query: SqlQuery, country: string, names: readonly ListedName[]): Promise<number> {
  if (!names.length) return 0;
  const byKey = new Map(names.map((n) => [n.name.toLowerCase(), n]));
  const rows = (await query(
    `INSERT INTO sticks_names AS n (key, name, man, woman, countries)
     SELECT x.key, x.name, x.gender = 'man', x.gender = 'woman', ARRAY[$4::text] FROM unnest($1::text[], $2::text[], $3::text[]) AS x(key, name, gender)
     ON CONFLICT (key) DO UPDATE SET man = n.man OR EXCLUDED.man, woman = n.woman OR EXCLUDED.woman,
       countries = CASE WHEN $4 = ANY(n.countries) THEN n.countries ELSE n.countries || $4::text END
      WHERE (EXCLUDED.man AND NOT n.man) OR (EXCLUDED.woman AND NOT n.woman) OR NOT $4 = ANY(n.countries)
     RETURNING n.key`,
    [[...byKey.keys()], [...byKey.values()].map((n) => n.name), [...byKey.values()].map((n) => n.gender), country],
  )) as unknown[];
  return rows.length;
}

const ready = new WeakSet<SqlQuery>();
/** The list, with the names it starts with. */
export async function ensureNamesList(query: SqlQuery): Promise<void> {
  if (ready.has(query)) return;
  await ensureTable(query, NAMES_TABLE_SQL);
  for (const country of Object.keys(NAMES)) {
    for (const gender of ["man", "woman"] as const) await addNames(query, country, NAMES[country]![gender].map((name) => ({ name, gender })));
  }
  ready.add(query);
}

/** The country of a space's business, as last read for any of its Sticks; null while it isn't known. */
export async function businessCountry(query: SqlQuery, spaceId: string): Promise<string | null> {
  try {
    await ensureTable(query, LOCALE_TABLE_SQL);
    const rows = (await query(
      `SELECT l.body->>'country' AS country FROM sticks_locale l JOIN bots b ON b.id = l.stick_id JOIN spaces s ON s.id = b."spaceId"
        WHERE s."organizationId" = (SELECT "organizationId" FROM spaces WHERE id = $1) AND l.body->>'country' IS NOT NULL
        ORDER BY l.updated_at DESC LIMIT 1`,
      [spaceId],
    )) as Array<{ country?: string }>;
    return rows[0]?.country ?? null;
  } catch (error) {
    // It only chooses a new Stick's name: the Stick is made all the same.
    console.error(JSON.stringify({ level: "warn", event: "business_country_not_read", error: String(error) }));
    return null;
  }
}

/** A name is held this long for a Stick that is being made, so that two made at the same moment never get the same one. */
const HELD = `interval '10 minutes'`;
/** "Ethan", "ethan" and "Ethan Botha" are one name to whoever reads the team list. Archived Sticks can come back: they count. */
const FIRST = (name: string) => `split_part(lower(btrim(${name})), ' ', 1)`;
const FREE = `(n.given_at IS NULL OR n.given_at < now() - ${HELD}) AND NOT EXISTS (SELECT 1 FROM bots b WHERE ${FIRST("b.name")} = n.key)`;
const FITS = `CASE WHEN $1 = 'man' THEN n.man ELSE n.woman END`;

/** How many names of a country nobody has, for a man and for a woman. */
export async function freeNames(query: SqlQuery, country: string): Promise<Record<Gender, number>> {
  await ensureNamesList(query);
  const rows = (await query(
    `SELECT count(*) FILTER (WHERE n.man)::int AS man, count(*) FILTER (WHERE n.woman)::int AS woman FROM sticks_names n WHERE $1 = ANY(n.countries) AND ${FREE}`,
    [country],
  )) as Array<Record<Gender, number>>;
  return { man: rows[0]?.man ?? 0, woman: rows[0]?.woman ?? 0 };
}

/**
 * A name no Stick on the platform has, held for the Stick that is being made: one from the company's country, else one
 * from another country. With every name taken it is one that this owner (`userId`) never sees twice.
 */
export async function takeName(query: SqlQuery, userId: string, gender: Gender, country: string | null = "ZA"): Promise<string> {
  const iso = (country ?? "").toUpperCase();
  const home = NAMES[iso] ? iso : "ZA";
  try {
    await ensureNamesList(query);
    const hold = (where: string, order: string, values: unknown[]) =>
      query(
        `UPDATE sticks_names SET given_at = now() WHERE key = (
           SELECT n.key FROM sticks_names n WHERE ${FITS} AND ${where} ORDER BY ${order} LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING name`,
        [gender, ...values],
      ) as Promise<Array<{ name?: string }>>;
    const free = await hold(FREE, `($2 = ANY(n.countries)) DESC, random()`, [home]);
    if (free[0]?.name) return free[0].name;
    const again = await hold(
      `NOT EXISTS (SELECT 1 FROM bots b WHERE ${FIRST("b.name")} = n.key AND (b."userId" = $3 OR b."spaceId" IN (SELECT "spaceId" FROM space_members WHERE "userId" = $3)))`,
      `($2 = ANY(n.countries)) DESC, n.given_at NULLS FIRST, random()`,
      [home, userId],
    );
    if (again[0]?.name) return again[0].name;
  } catch (error) {
    // A Stick is made all the same.
    console.error(JSON.stringify({ level: "warn", event: "stick_name_not_from_the_list", error: String(error) }));
  }
  return personName(home, gender);
}

/** Holds the name another Stick picked for a new one; false when a Stick on the platform has it already. */
export async function holdName(query: SqlQuery, name: string): Promise<boolean> {
  const first = name.trim().split(/\s+/)[0] ?? "";
  if (!first) return false;
  await ensureNamesList(query);
  // Not one of ours yet: it stands in the list for nobody, only to hold it.
  const rows = (await query(
    `INSERT INTO sticks_names AS n (key, name, given_at)
     SELECT lower($1::text), $1::text, now() WHERE NOT EXISTS (SELECT 1 FROM bots b WHERE ${FIRST("b.name")} = lower($1::text))
     ON CONFLICT (key) DO UPDATE SET given_at = now() WHERE n.given_at IS NULL OR n.given_at < now() - ${HELD}
     RETURNING n.key`,
    [first],
  )) as unknown[];
  return rows.length > 0;
}

/** The genders the list knows a name by; undefined for a name that isn't in it. */
export async function gendersOf(query: SqlQuery): Promise<(name: string | null | undefined) => Gender[] | undefined> {
  await ensureNamesList(query);
  const rows = (await query(`SELECT key, man, woman FROM sticks_names WHERE man OR woman`, [])) as Array<{ key: string; man: boolean; woman: boolean }>;
  const known = new Map(rows.map((r) => [r.key, [...(r.man ? (["man"] as const) : []), ...(r.woman ? (["woman"] as const) : [])] as Gender[]]));
  return (name) => known.get((name ?? "").trim().toLowerCase());
}

/** A name of its own, and a description (role, purpose, pronouns) for a server-made Stick of this owner. */
export async function namedStick(query: SqlQuery, userId: string, role: string, purpose: string, instructions: string, country: string | null = "ZA", rand: () => number = Math.random) {
  const gender = randomGender(rand);
  return { name: await takeName(query, userId, gender, country), description: `${role}\n${purpose} ${pronouns(gender)}`, instructions };
}

/** Renames a Stick still called by its role (made before names): it gets a person's name and the role becomes its
 * description. A Stick someone already renamed is left alone. */
export async function renameRoleNamedStick(query: SqlQuery, id: string, role: string, purpose: string, now: Date, country: string | null = "ZA"): Promise<void> {
  const still = (await query(`SELECT "userId" FROM bots WHERE id = $1 AND name = $2`, [id, role])) as Array<{ userId: string }>;
  if (!still[0]) return;
  const s = await namedStick(query, still[0].userId, role, purpose, "", country);
  await query(`UPDATE bots SET name = $2, description = $3, "updatedAt" = $4 WHERE id = $1 AND name = $5`, [id, s.name, s.description, now, role]);
}
