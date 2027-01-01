// Everything that waits for a person, for the Asks page of the Sticks app (Ray 2026-12-23, agent queue item 290): GET
// /internal/asks. One read for the whole business, so the page never opens each Stick's chat to look: every question of
// home.ts with the block the app draws its card from and the team chat it was asked in, and the offers that no work waits
// for (new instructions, regular work). The answers go where they always went: threads.answer and the offers' own routes.
// Built by Claude Duet, 2026-12-23.
//
// Who sees what: a question only the person its run belongs to; an offer only the business's owner, who alone may answer it; one of regular
// work only the owner whose app it is about.
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type Block, waitingRows } from "./home.js";
import { type InstructionOffer, openOffers } from "./instruction-offers.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { openRoutineOffers, type RoutineOffer } from "./routine-offers.js";

export type Ask = {
  space: string;
  team: { id: string; name: string } | null;
  /** Shaped as threads/messages gives it, with only the block that asks. */
  message: { id: string; runId: string; botId: string; createdAt: string; blocks: Block[] };
};
export type Asks = { asks: Ask[]; instructions: InstructionOffer[]; routines: RoutineOffer[] };

/** `offersOf` is the space whose offers this person may answer; undefined for anyone but the owner. */
export async function openAsks(
  deps: { prisma: PrismaClient; query: SqlQuery; label: (app: string) => string; asSystem: <T>(fn: () => Promise<T>) => Promise<T> },
  who: { userId: string; offersOf?: string },
): Promise<Asks> {
  const { prisma, query, label, asSystem } = deps;
  const [rows, instructions, routines] = await Promise.all([
    asSystem(() => waitingRows(prisma, who.userId)),
    who.offersOf ? openOffers(query, who.offersOf) : [],
    who.offersOf ? openRoutineOffers(query, who.offersOf, who.userId, label) : [],
  ]);
  return {
    // A card brought to the senior chief's chat from a company (relayed-asks.ts) stands here under that company already.
    asks: rows.filter((r) => r.block.relayed !== true).map((r) => ({
      space: r.space,
      team: r.team,
      message: { id: r.waiting.message, runId: r.run, botId: r.waiting.stick.id, createdAt: r.waiting.asked_at, blocks: [r.block] },
    })),
    instructions,
    routines,
  };
}
