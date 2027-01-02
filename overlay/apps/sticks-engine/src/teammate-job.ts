// What a yes to "Change what Tammy does?" changes (Ray 2027-01-02, agent queue item 1330: "I sent but that don't mean role changed").
// A Stick's job is the title on the first line of its description: the team list shows it and it decides the ready-made training
// (stick-training.ts). The change wrote only the instructions, so a cashier given another job stayed "Cashier", with a cashier's
// training, and nothing said that the change was done. Now (patch 0174):
//
// - The same card changes the title too, in words ("Job: Cashier becomes Sales."), and the training follows at once.
// - The platform's own marked lines stay as they are, whatever the Stick that writes the new text leaves out. The card used to say
//   "The platform's own lines also change, on: role.", which nobody understands.
// - The Stick that made the change is told to say that it is done, and where it shows.
//
// Nobody gets more rights by it: a change can't make a chief of staff or an HR Stick, nor move one of a team that Sticks planned
// (its access hangs on its title). Which records a Stick may open follows its job too (record-access.ts): what the new job needs on
// top waits for the owner's yes on a card of its own, as at a hire. Its apps and sign-ins don't hang on its job.
import { createHash } from "node:crypto";
import { hiringKind } from "./hiring.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { presetMember } from "./preset-team-list.js";
import { ROLE_START } from "./role-training.js";
import { describedAs, genderIn, withoutPronouns } from "./stick-names.js";
import { jobTitle } from "./stick-training.js";
import { BLOCKS, blockName } from "./teammate-brief.js";

const MAX_TITLE = 60;

/** The title as people read it. */
export const titleOf = (description: string | null | undefined): string => jobTitle(withoutPronouns(description));
const sameTitle = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What the description becomes, with the Stick's own pronouns (the app draws it by them), or why it can't. Pure; tested. */
export function newJob(now: { spawnKey: string | null; description: string | null }, said: string): { description: string } | { error: string } {
  const next = { spawnKey: now.spawnKey, description: withoutPronouns(said) };
  const title = titleOf(said);
  if (!title || title.length > MAX_TITLE) return { error: "description starts with the job title alone on the first line, for example \"Sales recorder\", and says what it does on the next." };
  const moved = !sameTitle(title, titleOf(now.description));
  if (hiringKind(now) !== hiringKind(next)) return { error: "A Stick can't be made chief of staff or HR, or stop being it, this way. The owner does that in the app." };
  if (moved && presetMember(now)) return { error: "This Stick's job is part of a team that Sticks planned, so its title stays. Send the instructions without description." };
  const gender = genderIn(now.description) ?? genderIn(said);
  return { description: gender ? describedAs(said, gender) : said };
}

/** The new text with the platform's own lines as they stand now: in the place the new text gives them, else at its end. Pure; tested. */
export function keepPlatformLines(now: string, next: string): string {
  const left = new Map([...now.matchAll(BLOCKS)].map((m) => [blockName(m), m[0]]));
  const text = next
    .replace(BLOCKS, (...m) => {
      const name = blockName(m);
      const kept = left.get(name) ?? "";
      left.delete(name);
      return kept;
    })
    .trim();
  return [text, ...left.values()].filter(Boolean).join("\n\n");
}

/** A mark of a Stick's words without the platform's lines: a yes holds while these stand, whatever Sticks itself wrote since. Pure; tested. */
export const ownWordsMark = (text: string): string =>
  createHash("sha256").update(text.replace(BLOCKS, "\n").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n")).digest("hex").slice(0, 16);

/** The card's lines on the job, above those on the instructions. Empty when it stays. Pure; tested. */
export function jobLines(now: string | undefined, next: string): string[] {
  const [was, is] = [titleOf(now), titleOf(next)];
  const does = withoutPronouns(next).split("\n").slice(1).join(" ").replace(/\s+/g, " ").trim();
  const job = !is || sameTitle(was, is) ? "" : was ? `Job: ${was} becomes ${is}.` : `Job: ${is}.`;
  return job ? [job, ...(does ? [`In the team list: ${does}`] : []), ""] : does ? [`In the team list: ${does}`, ""] : [];
}

export type Changed = { botId: string; name: string; before: { instructions: string; description: string }; description: string };

/** After the yes: the training for the job, now and not at the next pass, and what the Stick that made the change is told. */
export async function afterChange(train: (stick: string) => Promise<unknown>, done: Changed): Promise<string> {
  const [was, is] = [titleOf(done.before.description), titleOf(done.description)];
  const moved = Boolean(is) && !sameTitle(was, is);
  // A Stick from before the training that kept its job is still its owner's own step (stick-training.ts).
  if (moved || done.before.instructions.includes(ROLE_START)) await train(done.botId);
  return (
    `This is done. Tell whoever asked, in one short line, for example "Done: ${moved ? `${done.name}'s job is ${is} now, and ` : ""}${done.name} works by the new words." ` +
    `They can look it up in the app, in ${done.name}'s settings: Label has the job, Instructions the words, and Earlier instructions the ones before.`
  );
}

/** What a Stick is made for and does now, for [newJob]. */
export async function jobOf(query: SqlQuery, id: string): Promise<{ spawnKey: string | null; description: string | null } | undefined> {
  return ((await query(`SELECT "spawnKey", description FROM bots WHERE id = $1`, [id])) as Array<{ spawnKey: string | null; description: string | null }>)[0];
}
