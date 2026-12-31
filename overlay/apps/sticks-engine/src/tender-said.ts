// What the owner told a Stick for the forms counts only when the owner wrote it. A model can make up a number and say that
// it was told: seen with a test model, which put an invented registration number, telephone and email in a pack. So plain
// code looks for each fact (toldIn, tender-pack.ts) in the messages that the person themselves wrote to this Stick.
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { pulsarNameFor } from "./asker.js";
import { blocksText } from "./keep-going-wiring.js";
import type { SqlQuery } from "./plugin-draft-store.js";

const MOST_MESSAGES = 400;
/** What the person who asks wrote to this Stick; when nobody asks just now, what the business's owners wrote. */
export async function wordsOfPerson(deps: { query: SqlQuery; prisma: PrismaClient; asSystem: <T>(fn: () => Promise<T>) => Promise<T> }, stick: string, requestedBy?: string): Promise<string[]> {
  const rows = await deps.asSystem(() =>
    deps.prisma.message.findMany({ where: { role: "user", authorUserId: { not: null }, thread: { botId: stick } }, orderBy: { createdAt: "desc" }, take: MOST_MESSAGES, select: { blocks: true, authorUserId: true } }),
  );
  const theirs = new Map<string, boolean>();
  for (const id of new Set(rows.map((r) => r.authorUserId!))) {
    if (requestedBy) theirs.set(id, (await pulsarNameFor(deps.query, stick, id)) === requestedBy);
    else {
      const [at] = (await deps.query(
        `SELECT m.role FROM bots b JOIN spaces s ON s.id = b."spaceId" JOIN member m ON m."organizationId" = s."organizationId" WHERE b.id = $1 AND m."userId" = $2`,
        [stick, id],
      )) as { role: string | null }[];
      theirs.set(id, (at?.role ?? "").split(",").some((r) => r.trim() === "owner"));
    }
  }
  return rows.filter((r) => theirs.get(r.authorUserId!)).map((r) => blocksText(r.blocks)).filter(Boolean);
}
