// A teammate's setup, looked at and changed with one yes (Ray 2027-01-02, agent queue item 1330). He asked his chief of staff to
// have a cashier's work changed; it went to the HR Stick, and that one asked him for a yes only to read how the cashier is set up
// ("May I do this: list fleet?"), then for a second one to change it.
//
// - Reading it needs no yes any more (patch 0168, `ownTeam`), for the chief of staff and HR alone, in work that the owner of both
//   Sticks asked for, in the same business. What is read are the words the owner can open in the app, with no chat, mail or record
//   in them. Anybody else, and anything that can't be followed back to that owner, asks as before.
// - The change keeps its yes, in every mode. Its card shows what is new and what goes, not two lengths and a whole text.
import type { Asker } from "./asker.js";
import { effectiveKind, hiringKind } from "./hiring.js";
import { LESSON_HOST_SPAWN_PREFIX } from "./lesson-host.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { CHAT_STICK_SPAWN_PREFIX } from "./preset-team-list.js";
import { PRIVATE_SPAWN_PREFIX } from "./private-stick-key.js";

/** Sticks that talk to outsiders, or that no other Stick sees. */
const APART = [LESSON_HOST_SPAWN_PREFIX, ONBOARDING_SPAWN_KEY, CHAT_STICK_SPAWN_PREFIX, PRIVATE_SPAWN_PREFIX];
const apart = (spawnKey: string | null) => APART.some((p) => (spawnKey ?? "").startsWith(p));

type Row = { spaceId: string; userId: string; spawnKey: string | null; description: string | null; parentBotId: string | null };
export type OwnTeamDeps = { query: SqlQuery; asker: (stick: string, run: string, someoneElse: boolean) => Promise<Asker | undefined> };
export type OwnTeamLook = { stick: string; run: string; someoneElse: boolean; id?: string | undefined; name?: string | undefined };

const rowOf = async (query: SqlQuery, id: string): Promise<Row | undefined> =>
  ((await query(`SELECT "spaceId", "userId", "spawnKey", description, "parentBotId" FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [id])) as Row[])[0];

/** Whether this look at a teammate's setup needs no yes. */
export async function readsOwnTeam(d: OwnTeamDeps, look: OwnTeamLook): Promise<boolean> {
  if (!look.id === !look.name) return false;
  const me = await rowOf(d.query, look.stick);
  if (!me || apart(me.spawnKey)) return false;
  const parent = me.parentBotId ? await rowOf(d.query, me.parentBotId) : undefined;
  if (effectiveKind(me, parent) === "other") return false;
  const asked = await d.asker(look.stick, look.run, look.someoneElse);
  if (!asked || asked.unasked || asked.userId !== me.userId) return false;
  const found = (await d.query(
    `SELECT "spawnKey" FROM bots WHERE "spaceId" = $1 AND "userId" = $2 AND "archivedAt" IS NULL AND ${look.id ? "id" : "name"} = $3 LIMIT 2`,
    [me.spaceId, me.userId, look.id ?? look.name],
  )) as Array<{ spawnKey: string | null }>;
  return found.length === 1 && !apart(found[0]!.spawnKey);
}

/** A teammate's name and instructions as they stand, for the card: one of the same business as the Stick that asks. */
export async function teammateBrief(query: SqlQuery, stick: string, id: unknown): Promise<{ name: string; instructions: string } | undefined> {
  const rows = (await query(
    `SELECT t.name, t.instructions FROM bots t JOIN bots me ON me."spaceId" = t."spaceId" WHERE me.id = $1 AND t.id = $2`,
    [stick, String(id ?? "")],
  )) as Array<{ name: string; instructions: string | null }>;
  return rows[0] && { name: rows[0].name, instructions: rows[0].instructions ?? "" };
}

/** The platform's own lines in a Stick's instructions, which the engine keeps up by itself. Both ways of marking them. */
const BLOCKS = /<!-- sticks-([a-z0-9-]+):start -->[\s\S]*?<!-- sticks-\1:end -->|<!-- sticks:([a-z0-9-]+) -->[\s\S]*?<!-- \/sticks:\2 -->/g;
const blocksOf = (text: string) => new Map([...text.matchAll(BLOCKS)].map((m) => [(m[1] ?? m[2])!.replace(/-/g, " "), m[0].replace(/\s+/g, " ")]));
const ownLines = (text: string) => text.replace(BLOCKS, "\n").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);

/** What a new text changes, line by line: what is new, what goes, and which of the platform's own lines differ. Pure; tested. */
export function briefChange(now: string, next: string): { added: string[]; gone: string[]; platform: string[] } {
  const [before, after] = [ownLines(now), ownLines(next)];
  const [had, has] = [new Set(before), new Set(after)];
  const [blocksBefore, blocksAfter] = [blocksOf(now), blocksOf(next)];
  return {
    added: after.filter((l) => !had.has(l)),
    gone: before.filter((l) => !has.has(l)),
    platform: [...new Set([...blocksBefore.keys(), ...blocksAfter.keys()])].filter((k) => blocksBefore.get(k) !== blocksAfter.get(k)),
  };
}

const bullet = (l: string) => (/^[-*•] /.test(l) ? l.replace(/^[*•]/, "-") : `- ${l}`);

/** The lines under "Change what Tammy does?". Without the text of now, the whole new one. Pure; tested. */
export function briefLines(now: string | undefined, next: string): string[] {
  if (now === undefined) return ["The new words, in full:", ...ownLines(next).map(bullet)];
  const { added, gone, platform } = briefChange(now, next);
  const more = [
    ...(added.length ? ["New:", ...added.map(bullet)] : []),
    ...(gone.length ? [`${added.length ? "\n" : ""}No longer:`, ...gone.map(bullet)] : []),
    ...(platform.length ? [`${added.length || gone.length ? "\n" : ""}The platform's own lines also change, on: ${platform.join(", ")}.`] : []),
  ];
  if (!more.length) return ["Only the order or the spacing of the words changes."];
  return [...more, "\nEverything else stays as it is."];
}

/** Told to a chief of staff at each turn of its owner's: the change is made here, without a second Stick in between. */
export const CHIEF_BRIEF_NOTE =
  "[Note from Sticks] When your owner wants a Stick on your team to work differently, change it yourself, in this turn: list_fleet with its bot_id, then " +
  "set_child_instructions with the whole new text. Your owner sees the new words on one card, and one yes makes the change. Don't ask for it in words first and don't hand it to HR.";

/** For sticksRunNotes (patch 0075): that line, for a chief of staff whose own owner this turn is for. */
export async function chiefBriefNote(query: SqlQuery, r: { botId: string; userId: string; trigger: string }, conversational: (trigger: string) => boolean): Promise<string | undefined> {
  if (r.trigger === "messaging" || !conversational(r.trigger)) return undefined;
  const me = await rowOf(query, r.botId);
  return me && me.userId === r.userId && !apart(me.spawnKey) && hiringKind(me) === "chief" ? CHIEF_BRIEF_NOTE : undefined;
}
