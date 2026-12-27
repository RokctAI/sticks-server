// What every Stick needs before it can run, for Sticks our code makes with SQL (the hub's Lead, onboarding). The
// app's own "new Stick" goes through upstream's createBot, which makes the same rows. Without a thread the engine
// refuses to list the space's Sticks ("Bot is missing its thread"); without a computer every run fails ("Bot has no
// computer", seen on the hub 2026-12-10). The computer is the space owner's team computer, as upstream's default
// (COMPUTER_DEFAULT_MODE team): scope key team:<space>:<user>, home key team-<sha256(space:user) first 32>.
import { createHash, randomUUID } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";

/** Upstream's computerScopeKey and computerHomeKey for a team computer (packages/db/src/computers/computers.ts). */
export function teamComputerKeys(spaceId: string, userId: string): { scopeKey: string; homeKey: string } {
  const digest = createHash("sha256").update(`${spaceId}:${userId}`).digest("hex").slice(0, 32);
  return { scopeKey: `team:${spaceId}:${userId}`, homeKey: `team-${digest}` };
}

/** Adds the Stick's chat thread and links it to the space's team computer, each only when missing. */
export async function ensureStickSetup(
  query: SqlQuery,
  bot: { id: string; spaceId: string; userId: string },
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await query(
    `INSERT INTO threads (id, "spaceId", "botId", "userId", "createdAt") VALUES ($1, $2, $3, $4, $5) ON CONFLICT ("botId") DO NOTHING`,
    [randomUUID(), bot.spaceId, bot.id, bot.userId, now],
  );
  const { scopeKey, homeKey } = teamComputerKeys(bot.spaceId, bot.userId);
  const kind = (env.SANDBOX_PROVIDER ?? "").trim() || "docker";
  // No key is named after ON CONFLICT: a computer has two, scopeKey and homeKey. With one named, Postgres fails one of
  // two sign-ins at the same moment on the other, and what came after this for the new Stick was never done.
  await query(
    `INSERT INTO computers (id, "spaceId", "userId", scope, "scopeKey", "homeKey", kind, "createdAt", "updatedAt")
     VALUES ($1, $2, $3, 'team', $4, $5, $6, $7, $7) ON CONFLICT DO NOTHING`,
    [randomUUID(), bot.spaceId, bot.userId, scopeKey, homeKey, kind, now],
  );
  await query(
    `UPDATE bots SET "computerId" = (SELECT id FROM computers WHERE "scopeKey" = $1), "updatedAt" = $3
     WHERE id = $2 AND "computerId" IS NULL`,
    [scopeKey, bot.id, now],
  );
}
