// Instruction offers (Ray 2026-12-12, from Duet): when the owner tells a Stick a standing rule ("you only write,
// never draw"), the Stick writes its whole proposed instructions to its memory note OFFER_PATH. Plain code turns the
// note into an offer card for the owner (no model turn, no credits) and clears the note. Nothing changes until the
// owner taps Update; Not now drops it. Accepting keeps every engine-managed block (<!-- sticks:... --> ... <!--
// /sticks:... -->) and replaces only the free text, the part the owner edits on the Stick's Instructions page.
import { randomUUID } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";

export const OFFER_PATH = "instructions-offer.md";
export const MAX_OFFER_CHARS = 4000;

export const INSTRUCTION_OFFERS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_instruction_offers (
  id text PRIMARY KEY,
  bot_id text NOT NULL,
  proposed text NOT NULL,
  decision text,
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz
)`;

export type InstructionOffer = { id: string; botId: string; proposed: string; decision: "update" | "not_now" | null; at: string };

const BLOCK = /<!-- sticks:([a-z0-9-]+) -->[\s\S]*?<!-- \/sticks:\1 -->/g;

/** The owner-editable part of a Stick's instructions (engine blocks removed). Pure; tested. */
export function freeText(instructions: string): string {
  return instructions.replace(BLOCK, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** The proposed text in place of the free text, every engine block kept after it. Pure; tested. */
export function applyOffer(current: string, proposed: string): string {
  const blocks = current.match(BLOCK) ?? [];
  return [freeText(proposed), ...blocks].filter(Boolean).join("\n\n");
}

/** Turns every Stick's filled offer note into one open offer (a newer note replaces an older open one). */
export async function collectOffers(query: SqlQuery, now: Date = new Date()): Promise<number> {
  await query(INSTRUCTION_OFFERS_TABLE_SQL, []);
  const notes = (await query(
    `SELECT "botId" AS bot_id, content FROM memory_documents WHERE scope = 'bot' AND path = $1 AND content <> ''`,
    [OFFER_PATH],
  )) as Array<{ bot_id: string; content: string }>;
  let made = 0;
  for (const n of notes) {
    const proposed = freeText(n.content).slice(0, MAX_OFFER_CHARS);
    await query(`UPDATE memory_documents SET content = '', "updatedAt" = $3 WHERE "botId" = $1 AND scope = 'bot' AND path = $2`, [n.bot_id, OFFER_PATH, now]);
    if (!proposed) continue;
    await query(`DELETE FROM sticks_instruction_offers WHERE bot_id = $1 AND decision IS NULL`, [n.bot_id]);
    await query(`INSERT INTO sticks_instruction_offers (id, bot_id, proposed, created_at) VALUES ($1, $2, $3, $4)`, [randomUUID(), n.bot_id, proposed, now]);
    made++;
  }
  return made;
}

type OfferRow = { id: string; bot_id: string; proposed: string; created_at: Date | string };
const offerOf = (r: OfferRow): InstructionOffer => ({ id: r.id, botId: r.bot_id, proposed: r.proposed, decision: null, at: new Date(r.created_at).toISOString() });

/** The open offer for one Stick, if any. */
export async function openOffer(query: SqlQuery, botId: string): Promise<InstructionOffer | null> {
  await query(INSTRUCTION_OFFERS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT id, bot_id, proposed, created_at FROM sticks_instruction_offers WHERE bot_id = $1 AND decision IS NULL ORDER BY created_at DESC LIMIT 1`,
    [botId],
  )) as OfferRow[];
  return rows[0] ? offerOf(rows[0]) : null;
}

/** The open offer of each Stick in a space, as `openOffer` gives it, the oldest first. */
export async function openOffers(query: SqlQuery, spaceId: string): Promise<InstructionOffer[]> {
  await query(INSTRUCTION_OFFERS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT DISTINCT ON (o.bot_id) o.id, o.bot_id, o.proposed, o.created_at FROM sticks_instruction_offers o JOIN bots b ON b.id = o.bot_id
      WHERE b."spaceId" = $1 AND b."archivedAt" IS NULL AND o.decision IS NULL ORDER BY o.bot_id, o.created_at DESC`,
    [spaceId],
  )) as OfferRow[];
  return rows.map(offerOf).sort((a, b) => a.at.localeCompare(b.at));
}

/** The owner's answer. Update saves the instructions; Not now only closes the card. A repeat answer is a no-op. */
export async function answerOffer(query: SqlQuery, id: string, decision: unknown, now: Date = new Date()): Promise<{ ok: boolean; saved: boolean }> {
  if (decision !== "update" && decision !== "not_now") throw new Error("decision must be update or not_now");
  await query(INSTRUCTION_OFFERS_TABLE_SQL, []);
  const rows = (await query(
    `UPDATE sticks_instruction_offers SET decision = $2, answered_at = $3 WHERE id = $1 AND decision IS NULL RETURNING bot_id, proposed`,
    [id, decision, now],
  )) as Array<{ bot_id: string; proposed: string }>;
  const r = rows[0];
  if (!r || decision !== "update") return { ok: true, saved: false };
  const cur = (await query(`SELECT instructions FROM bots WHERE id = $1`, [r.bot_id])) as Array<{ instructions: string | null }>;
  if (!cur[0]) return { ok: true, saved: false };
  await query(`UPDATE bots SET instructions = $2, "updatedAt" = $3 WHERE id = $1`, [r.bot_id, applyOffer(cur[0].instructions ?? "", r.proposed), now]);
  return { ok: true, saved: true };
}

/** Which Stick an offer belongs to, for the route's ownership check. */
export async function offerBot(query: SqlQuery, id: string): Promise<string | null> {
  await query(INSTRUCTION_OFFERS_TABLE_SQL, []);
  const rows = (await query(`SELECT bot_id FROM sticks_instruction_offers WHERE id = $1`, [id])) as Array<{ bot_id: string }>;
  return rows[0]?.bot_id ?? null;
}
