// The memory notes Sticks write for plain code to pick up: instruction offers, things noticed, regular work, and the
// boards' calls, briefs, minutes and reports (agent queue item 338). What a Stick saves is encrypted at rest, so plain
// SQL gets scrambled text: every such note is read here, through upstream's own client, which decrypts it. A note our
// own SQL wrote is not encrypted and reads the same way.
//
// A note that can't be decrypted (its key is gone, or it was moved between spaces) counts as unwritten and is left as it
// is, so one bad note never stops the others. A database that doesn't answer is an error, not an unwritten note.
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import type { SqlQuery } from "./plugin-draft-store.js";

export type AsSystem = <T>(fn: () => Promise<T>) => Promise<T>;

export type StickNote = { id: string; botId: string; path: string; revision: number; content: string };
export type StickNotes = {
  /** The words of one Stick's note, "" when there is none. */
  read(botId: string, path: string): Promise<string>;
  /** Every Stick's written note at a path, or at each path that starts with these letters. */
  written(path: string | { startsWith: string }): Promise<StickNote[]>;
};

/** Reads notes through upstream's client, as the system. `unreadable` hears of a note that can't be decrypted. */
export function prismaStickNotes(prisma: PrismaClient, asSystem: AsSystem, unreadable: (botId: string, path: string, error: unknown) => void = () => undefined): StickNotes {
  const content = async (n: { id: string; botId: string | null; path: string }): Promise<string> => {
    try {
      return (await prisma.memoryDocument.findUnique({ where: { id: n.id } }))?.content ?? "";
    } catch (error) {
      if (fromDatabase(error)) throw error;
      unreadable(n.botId ?? "", n.path, error);
      return "";
    }
  };
  return {
    read: (botId, path) =>
      asSystem(async () => {
        const note = await prisma.memoryDocument.findFirst({ where: { botId, scope: "bot", path }, select: { id: true, botId: true, path: true } });
        return note ? content(note) : "";
      }),
    written: (path) =>
      asSystem(async () => {
        const filled = await prisma.memoryDocument.findMany({
          where: { scope: "bot", path, NOT: { content: "" } },
          select: { id: true, botId: true, path: true, revision: true },
        });
        const out: StickNote[] = [];
        for (const n of filled) {
          const words = n.botId ? await content(n) : "";
          if (n.botId && words.trim()) out.push({ id: n.id, botId: n.botId, path: n.path, revision: n.revision, content: words });
        }
        return out;
      }),
  };
}

/** The database failed, rather than the note. */
export const fromDatabase = (error: unknown) => error instanceof Error && error.name.startsWith("PrismaClient");

/** Empties a note that was read, unless the Stick has written it again since: then the new words wait for the next look. */
export async function clearNote(query: SqlQuery, note: Pick<StickNote, "id" | "revision">, now: Date): Promise<void> {
  await query(`UPDATE memory_documents SET content = '', "updatedAt" = $3 WHERE id = $1 AND revision = $2`, [note.id, note.revision, now]);
}
