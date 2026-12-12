// Noticed for you (Ray 2026-12-11, render approved, from Duet): while a Stick reads the owner's connected mail and
// dates, it can note things the owner should act on ("Resend the label quote: your 10 Dec request bounced"). The
// Stick appends "- title | why" lines to its memory note NOTICED_PATH; plain code moves them into a list the app shows
// on Tasks (no model turn, no credits) and clears the note. Nothing happens until the owner taps one: Do it turns it
// into a task for that Stick (the app gives the task), Dismiss drops it.
import { randomUUID } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";

export const NOTICED_PATH = "noticed.md";
export const MAX_OPEN_PER_STICK = 10;

export const NOTICED_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_noticed (
  id text PRIMARY KEY,
  bot_id text NOT NULL,
  title text NOT NULL,
  why text NOT NULL DEFAULT '',
  decision text,
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz
)`;

export type Noticed = { id: string; botId: string; title: string; why: string; at: string };

/** "- title | why" lines of a note (bullets optional). Pure; tested. */
export function parseNoticed(note: string): Array<{ title: string; why: string }> {
  const out: Array<{ title: string; why: string }> = [];
  for (const raw of note.split("\n")) {
    const line = raw.replace(/^\s*(?:[-*]|\d+\.)\s*/, "").trim();
    if (!line) continue;
    const [title, ...rest] = line.split("|");
    const t = title!.trim().slice(0, 140);
    if (t) out.push({ title: t, why: rest.join("|").trim().slice(0, 400) });
  }
  return out;
}

/** Moves every Stick's filled note into open items; a title already open for that Stick is not added twice. */
export async function collectNoticed(query: SqlQuery, now: Date = new Date()): Promise<number> {
  await query(NOTICED_TABLE_SQL, []);
  const notes = (await query(
    `SELECT "botId" AS bot_id, content FROM memory_documents WHERE scope = 'bot' AND path = $1 AND content <> ''`,
    [NOTICED_PATH],
  )) as Array<{ bot_id: string; content: string }>;
  let made = 0;
  for (const n of notes) {
    await query(`UPDATE memory_documents SET content = '', "updatedAt" = $3 WHERE "botId" = $1 AND scope = 'bot' AND path = $2`, [n.bot_id, NOTICED_PATH, now]);
    const open = (await query(`SELECT title FROM sticks_noticed WHERE bot_id = $1 AND decision IS NULL`, [n.bot_id])) as Array<{ title: string }>;
    const seen = new Set(open.map((o) => o.title.toLowerCase()));
    for (const item of parseNoticed(n.content)) {
      if (seen.has(item.title.toLowerCase()) || seen.size >= MAX_OPEN_PER_STICK) continue;
      seen.add(item.title.toLowerCase());
      await query(`INSERT INTO sticks_noticed (id, bot_id, title, why, created_at) VALUES ($1, $2, $3, $4, $5)`, [randomUUID(), n.bot_id, item.title, item.why, now]);
      made++;
    }
  }
  return made;
}

/** Open items for every Stick in one space, newest first. */
export async function listNoticed(query: SqlQuery, spaceId: string): Promise<Noticed[]> {
  await query(NOTICED_TABLE_SQL, []);
  const rows = (await query(
    `SELECT n.id, n.bot_id, n.title, n.why, n.created_at FROM sticks_noticed n JOIN bots b ON b.id = n.bot_id
     WHERE b."spaceId" = $1 AND n.decision IS NULL ORDER BY n.created_at DESC LIMIT 30`,
    [spaceId],
  )) as Array<{ id: string; bot_id: string; title: string; why: string; created_at: Date | string }>;
  return rows.map((r) => ({ id: r.id, botId: r.bot_id, title: r.title, why: r.why, at: new Date(r.created_at).toISOString() }));
}

/** The owner's answer (do | dismiss). Returns the item so the app can give the task. A repeat answer is a no-op. */
export async function answerNoticed(query: SqlQuery, id: string, decision: unknown, now: Date = new Date()): Promise<{ ok: boolean; item: Noticed | null }> {
  if (decision !== "do" && decision !== "dismiss") throw new Error("decision must be do or dismiss");
  await query(NOTICED_TABLE_SQL, []);
  const rows = (await query(
    `UPDATE sticks_noticed SET decision = $2, answered_at = $3 WHERE id = $1 AND decision IS NULL RETURNING id, bot_id, title, why, created_at`,
    [id, decision, now],
  )) as Array<{ id: string; bot_id: string; title: string; why: string; created_at: Date | string }>;
  const r = rows[0];
  return { ok: true, item: r ? { id: r.id, botId: r.bot_id, title: r.title, why: r.why, at: new Date(r.created_at).toISOString() } : null };
}

/** Which Stick an item belongs to, for the route's ownership check. */
export async function noticedBot(query: SqlQuery, id: string): Promise<string | null> {
  await query(NOTICED_TABLE_SQL, []);
  const rows = (await query(`SELECT bot_id FROM sticks_noticed WHERE id = $1`, [id])) as Array<{ bot_id: string }>;
  return rows[0]?.bot_id ?? null;
}
