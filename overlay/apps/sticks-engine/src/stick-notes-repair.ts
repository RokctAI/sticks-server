// Puts right what was made from Sticks' notes while they were read scrambled (agent queue item 338, stick-notes.ts).
import { CIPHERTEXT_PREFIX } from "../../../packages/db/src/encryption/content-crypto.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { BOARD_REPORTS_PATH } from "./board-notes.js";
import { BOARDS_TABLE_SQL } from "./boards.js";
import { INSTRUCTION_OFFERS_TABLE_SQL, OFFER_PATH } from "./instruction-offers.js";
import { NOTICED_PATH, NOTICED_TABLE_SQL } from "./noticed.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { type AsSystem, fromDatabase, prismaStickNotes } from "./stick-notes.js";

/** Text that is, or holds, a note as the database keeps it. */
const SCRAMBLED = `${CIPHERTEXT_PREFIX}%`;
const holdsScrambled = (text: string) => text.includes(CIPHERTEXT_PREFIX);

/**
 * Run at each start; once nothing scrambled is left it changes nothing. A scrambled card goes, and if it was still open
 * the note's last words are put back, so the card comes again and can be read. The same for an instructions card that was
 * accepted: the scrambled text leaves the Stick's instructions, and the owner is asked again. Scrambled minutes go (the
 * members who wrote them are deleted, so the words are gone), and so do scrambled reports.
 */
export async function repairScrambled(query: SqlQuery, prisma: PrismaClient, asSystem: AsSystem): Promise<{ cards: number; instructions: number; minutes: number; reports: number }> {
  for (const table of [INSTRUCTION_OFFERS_TABLE_SQL, NOTICED_TABLE_SQL, BOARDS_TABLE_SQL]) await query(table, []);
  const rewrite = async (botId: string, path: string) => {
    const note = await prisma.memoryDocument.findFirst({ where: { botId, scope: "bot", path }, select: { id: true, revision: true } });
    if (!note) return;
    const empty = (await query(`SELECT 1 FROM memory_documents WHERE id = $1 AND content = ''`, [note.id])) as unknown[];
    if (!empty.length) return;
    // An emptied note keeps its revision, so the words it held are that revision's.
    const kept = await prisma.memoryRevision.findFirst({ where: { documentId: note.id, revision: note.revision } }).catch((error) => {
      if (fromDatabase(error)) throw error;
      return null;
    });
    if (kept?.content.trim()) await prisma.memoryDocument.update({ where: { id: note.id }, data: { content: kept.content } });
  };
  return asSystem(async () => {
    const offers = (await query(
      `SELECT DISTINCT o.bot_id FROM sticks_instruction_offers o JOIN bots b ON b.id = o.bot_id
        WHERE o.proposed LIKE $1 AND b."archivedAt" IS NULL AND (o.decision IS NULL OR (o.decision = 'update' AND b.instructions LIKE $1))`,
      [SCRAMBLED],
    )) as Array<{ bot_id: string }>;
    for (const o of offers) await rewrite(o.bot_id, OFFER_PATH);
    const noticed = (await query(`SELECT DISTINCT bot_id FROM sticks_noticed WHERE title LIKE $1 AND decision IS NULL`, [SCRAMBLED])) as Array<{ bot_id: string }>;
    for (const n of noticed) await rewrite(n.bot_id, NOTICED_PATH);

    // The scrambled text has no spaces in it, so everything after it (the engine's own blocks) stays.
    const instructions = (await query(
      `UPDATE bots SET instructions = regexp_replace(instructions, '^\\S+\\s*', ''), "updatedAt" = now() WHERE instructions LIKE $1 RETURNING id`,
      [SCRAMBLED],
    )) as unknown[];
    const cards = [
      ...((await query(`DELETE FROM sticks_instruction_offers WHERE proposed LIKE $1 RETURNING id`, [SCRAMBLED])) as unknown[]),
      ...((await query(`DELETE FROM sticks_noticed WHERE title LIKE $1 RETURNING id`, [SCRAMBLED])) as unknown[]),
    ].length;
    const minutes = (await query(`UPDATE sticks_board_sittings SET minutes = NULL WHERE minutes LIKE $1 RETURNING id`, [SCRAMBLED])) as unknown[];

    let reports = 0;
    for (const n of await prismaStickNotes(prisma, (fn) => fn()).written(BOARD_REPORTS_PATH)) {
      if (!holdsScrambled(n.content)) continue;
      const parts = n.content.split("\n---\n");
      const kept = parts.filter((p) => !holdsScrambled(p));
      await prisma.memoryDocument.update({ where: { id: n.id }, data: { content: kept.join("\n---\n") } });
      reports += parts.length - kept.length;
    }
    return { cards, instructions: instructions.length, minutes: minutes.length, reports };
  });
}
