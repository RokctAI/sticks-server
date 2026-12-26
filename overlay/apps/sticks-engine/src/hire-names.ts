// A Stick that another Stick makes gets a name of its own too (patch 0103; Ray 2026-12-24: "Can a stick pick a new name
// that no business has a stick of the same name?"). The one that hires proposes a name. It stays when it is a person's
// name that no Stick on the platform has; else the new Stick gets one from the list (stick-names.ts). A name the owner
// chose is theirs and stays as it is. The new Stick is written down as a man or a woman, never both.
import { businessCountry } from "./company-locale.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { describedAs, genderIn, gendersOf, holdName, randomGender, takeName } from "./stick-names.js";

export type NewStick = { name: string; description: string; userId: string; spaceId: string; ownersName: boolean };

/** Whether the name is only the job ("HR", "Bookkeeper"): the job stands on the description's first line. */
export function isJob(name: string, description: string): boolean {
  if (/^\s*[,:(–-]/.test(description.slice(name.length)) && description.toLowerCase().startsWith(name.toLowerCase())) return false; // "Thandi, bookkeeper"
  const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const job = new Set([...words(description.split("\n")[0] ?? ""), "stick"]);
  const own = words(name);
  return own.length > 0 && own.every((w) => job.has(w));
}

export async function nameNewStick(query: SqlQuery, bot: NewStick, rand: () => number = Math.random): Promise<{ name: string; description: string; job: boolean }> {
  try {
    const known = (await gendersOf(query))(bot.name.trim().split(/\s+/)[0]);
    const gender = genderIn(bot.description) ?? (known?.length === 1 ? known[0]! : randomGender(rand));
    const description = describedAs(bot.description, gender);
    const job = !known && isJob(bot.name, bot.description);
    const keep = bot.ownersName || (!job && (await holdName(query, bot.name)));
    return { name: keep ? bot.name : await takeName(query, bot.userId, gender, await businessCountry(query, bot.spaceId)), description, job };
  } catch (error) {
    // A hire never fails on its name.
    console.error(JSON.stringify({ level: "warn", event: "new_stick_name_failed", error: String(error) }));
    return { name: bot.name, description: bot.description, job: false };
  }
}
