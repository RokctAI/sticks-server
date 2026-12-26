// A Stick assigned to a person (Ray 2026-12-06, decision log "Stick assigned to a person"). On Team and Ultra plans
// (feature assign_people) the owner assigns a Stick to a staff member as one of two kinds:
//   junior: does the same role's work at a lower level and drafts; the person reviews and finalises.
//   pa:     admin around the person (diary, calls, filing, follow-ups); no core role work.
// Both report to the person and take their instructions; the person owns the output. The Stick keeps its own account
// and rights, never the person's; money, customers and Pulsar data still need the owner. The owner can cap each
// assigned Stick's share of the plan's credit pool. Only the owner, admins and people with an assigned Stick may sign in
// to the app (signInAllowed). The screens wait on Ray's yes to the render; this is the server side.
import type { SqlQuery } from "./plugin-draft-store.js";

export const ASSIGNMENTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_assignments (
  bot_id text PRIMARY KEY,
  space_id text NOT NULL,
  person text NOT NULL,
  person_name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('junior', 'pa')),
  credit_cap real,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

export type AssignKind = "junior" | "pa";
export type Assignment = { botId: string; spaceId: string; person: string; personName: string; kind: AssignKind; creditCap: number | null };
export class AssignError extends Error {}

const START = "<!-- sticks-assigned:start -->";
const END = "<!-- sticks-assigned:end -->";

/** The instructions block for an assigned Stick. Pure; tested. */
export function assignedBlock(kind: AssignKind, personName: string): string {
  const who = personName.replace(/[\r\n<>]/g, " ").trim();
  const common =
    `You are assigned to ${who} on the team (their Pulsar sign-in, never a name in a message). You report to ${who} and take ` +
    `their instructions; ${who} owns the output. You keep your own account and rights and never use ${who}'s. Money, ` +
    "customers and Pulsar records still need the owner's approval, and the owner can override anything.";
  const role =
    kind === "junior"
      ? `You are ${who}'s junior in their role: you do the same kind of work at a lower level and draft it. You never finalise, ` +
        `submit or send the role's output yourself; hand every draft to ${who} to review and finalise. ` +
        `Finished work goes out under ${who}'s name as the one who signed it off (their name in the sign-off, never yours).`
      : `You are ${who}'s PA: you handle the admin around them (diary, calls, filing, follow-ups). You do no core work of ` +
        `their role; if asked, say it is ${who}'s own work and offer the admin around it instead.`;
  return `${START}\n${role}\n${common}\n${END}`;
}

/** Puts the block into the instructions, replacing an earlier one; null removes it. Pure; tested. */
export function withAssignedBlock(instructions: string, block: string | null): string {
  const a = instructions.indexOf(START);
  const e = instructions.indexOf(END);
  const base = a >= 0 && e > a ? (instructions.slice(0, a) + instructions.slice(e + END.length)).trim() : instructions.trim();
  return block ? `${base}\n\n${block}`.trim() : base;
}

/** Checks the body of an assignment request. Pure; tested. */
export function parseAssignment(body: Record<string, unknown>): { person: string; personName: string; kind: AssignKind; creditCap: number | null } {
  const person = typeof body.person === "string" ? body.person.trim() : "";
  const personName = typeof body.person_name === "string" ? body.person_name.trim().slice(0, 120) : "";
  const kind = body.kind;
  if (!person || person.includes("/")) throw new AssignError("person must be a Pulsar user");
  if (!personName) throw new AssignError("person_name is required");
  if (kind !== "junior" && kind !== "pa") throw new AssignError("kind must be junior or pa");
  let creditCap: number | null = null;
  if (body.credit_cap !== undefined && body.credit_cap !== null) {
    const n = Number(body.credit_cap);
    if (!Number.isFinite(n) || n <= 0 || n > 1) throw new AssignError("credit_cap must be a share between 0 and 1");
    creditCap = n;
  }
  return { person, personName, kind, creditCap };
}

/** Assigns a Stick (one person per Stick) and writes its instructions block. */
export async function saveAssignment(query: SqlQuery, spaceId: string, botId: string, body: Record<string, unknown>): Promise<Assignment> {
  const a = parseAssignment(body);
  await query(ASSIGNMENTS_TABLE_SQL, []);
  await query(
    `INSERT INTO sticks_assignments (bot_id, space_id, person, person_name, kind, credit_cap) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (bot_id) DO UPDATE SET person = EXCLUDED.person, person_name = EXCLUDED.person_name, kind = EXCLUDED.kind,
       credit_cap = EXCLUDED.credit_cap, updated_at = now()`,
    [botId, spaceId, a.person, a.personName, a.kind, a.creditCap],
  );
  await setInstructions(query, botId, assignedBlock(a.kind, a.personName));
  return { botId, spaceId, ...a };
}

/** Unassigns a Stick: the person loses this Stick (and sign-in, if it was their only one); the block is removed. */
export async function clearAssignment(query: SqlQuery, botId: string): Promise<void> {
  await query(ASSIGNMENTS_TABLE_SQL, []);
  await query(`DELETE FROM sticks_assignments WHERE bot_id = $1`, [botId]);
  await setInstructions(query, botId, null);
}

/** Somebody was taken off the business: every Stick that worked with them there works with nobody again. With no space (the
 *  one-tenant engine) it is every space. Returns the Sticks. */
export async function clearAssignmentsOf(query: SqlQuery, person: string, spaceId?: string): Promise<string[]> {
  await query(ASSIGNMENTS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT bot_id FROM sticks_assignments WHERE person = $1 AND ($2::text IS NULL OR space_id = $2)`,
    [person, spaceId ?? null],
  )) as Array<{ bot_id: string }>;
  for (const r of rows) await clearAssignment(query, r.bot_id);
  return rows.map((r) => r.bot_id);
}

async function setInstructions(query: SqlQuery, botId: string, block: string | null): Promise<void> {
  const rows = (await query(`SELECT instructions FROM bots WHERE id = $1`, [botId])) as Array<{ instructions: string | null }>;
  if (!rows[0]) return;
  const next = withAssignedBlock(rows[0].instructions ?? "", block);
  if (next !== (rows[0].instructions ?? "")) await query(`UPDATE bots SET instructions = $1, "updatedAt" = now() WHERE id = $2`, [next, botId]);
}

/** The space's assignments, each with its Stick's name (usesticks.com's People page shows it). */
export async function listAssignments(query: SqlQuery, spaceId: string): Promise<Array<Assignment & { botName: string }>> {
  await query(ASSIGNMENTS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT a.bot_id, a.space_id, a.person, a.person_name, a.kind, a.credit_cap, b.name FROM sticks_assignments a
     JOIN bots b ON b.id = a.bot_id AND b."archivedAt" IS NULL WHERE a.space_id = $1 ORDER BY a.person_name`,
    [spaceId],
  )) as Array<{ bot_id: string; space_id: string; person: string; person_name: string; kind: AssignKind; credit_cap: number | null; name: string }>;
  return rows.map((r) => ({ botId: r.bot_id, botName: r.name, spaceId: r.space_id, person: r.person, personName: r.person_name, kind: r.kind, creditCap: r.credit_cap }));
}

/** Whether a Pulsar user has a live assigned Stick (in this space, when known). */
export async function hasAssignedStick(query: SqlQuery, person: string, spaceId?: string): Promise<boolean> {
  await query(ASSIGNMENTS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT 1 FROM sticks_assignments a JOIN bots b ON b.id = a.bot_id AND b."archivedAt" IS NULL
     WHERE a.person = $1 AND ($2::text IS NULL OR a.space_id = $2) LIMIT 1`,
    [person, spaceId ?? null],
  )) as unknown[];
  return rows.length > 0;
}

/** Whether a Pulsar user is the person this Stick is assigned to (a live Stick). */
export async function isAssignedTo(query: SqlQuery, botId: string, person: string): Promise<boolean> {
  await query(ASSIGNMENTS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT 1 FROM sticks_assignments a JOIN bots b ON b.id = a.bot_id AND b."archivedAt" IS NULL
     WHERE a.bot_id = $1 AND a.person = $2 LIMIT 1`,
    [botId, person],
  )) as unknown[];
  return rows.length > 0;
}

/** Only the owner, admins and people with an assigned Stick sign in (Ray 2026-12-06). Pure; tested. */
export function signInAllowed(role: string, assigned: boolean): boolean {
  return role === "owner" || role === "admin" || assigned;
}
export const NO_STICK_ASSIGNED = "no_stick_assigned";
