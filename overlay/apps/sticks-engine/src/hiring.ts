// Who may make a new Stick (Ray 2026-12-10): a Stick that wants a new teammate asks the chief of staff, not the
// owner. The chief of staff makes an HR Stick when one is needed, and the HR Stick does the hiring. So only the
// chief of staff (the hub's Lead on the hub) and HR Sticks keep upstream's spawn_bot; every other Stick has it
// switched off (bots."disabledBuiltinTools", as stateless-stick.ts does) and is told to ask the chief of staff.
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { LESSON_HOST_SPAWN_PREFIX } from "./lesson-host.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export const HIRE_TOOL = "spawn_bot";

const BLOCK_START = "<!-- sticks-hiring:start -->";
const BLOCK_END = "<!-- sticks-hiring:end -->";

export const CHIEF_HIRING =
  `${BLOCK_START}\n` +
  "Hiring: other Sticks come to you when they need a new teammate; they do not ask the owner. Decide whether the " +
  "hire is really needed. If it is, hand it to the team's HR Stick. If there is no HR Stick yet, make one first with " +
  "spawn_bot (role HR, description starting with \"HR\"), then hand it the hire. Tell the owner in one line what was " +
  "hired and why.\n" +
  BLOCK_END;

export const HR_HIRING =
  `${BLOCK_START}\n` +
  "Hiring: you hire for the team when the chief of staff hands you a hire. Make the new Stick with spawn_bot, with a " +
  "clear name, role and instructions for the work it is hired for, and tell the chief of staff when it is done.\n" +
  BLOCK_END;

export const OTHERS_HIRING =
  `${BLOCK_START}\n` +
  "Hiring: you cannot make new Sticks. When the work needs a new teammate, ask the chief of staff Stick and say why.\n" +
  BLOCK_END;

type Row = { id: string; spawnKey: string | null; description: string | null; instructions: string | null; disabledBuiltinTools: string[] | null };

export type HiringKind = "chief" | "hr" | "other";

/** The chief of staff: tenant's onboarding Stick, the hub's Lead, or a Stick hired in the app as Chief of Staff. */
export function hiringKind(row: Pick<Row, "spawnKey" | "description">): HiringKind {
  const key = row.spawnKey ?? "";
  const role = (row.description ?? "").trim();
  if (key.startsWith("chief-of-staff:") || key === LEAD_SPAWN_KEY || /^chief of staff\b/i.test(role)) return "chief";
  if (/^(hr\b|human resources\b)/i.test(role)) return "hr";
  return "other";
}

/** The instructions with the hiring block for [kind], replacing an older one. */
export function withHiring(instructions: string | null, kind: HiringKind): string {
  const block = kind === "chief" ? CHIEF_HIRING : kind === "hr" ? HR_HIRING : OTHERS_HIRING;
  const text = instructions ?? "";
  const start = text.indexOf(BLOCK_START);
  const end = text.indexOf(BLOCK_END);
  const rest = start >= 0 && end > start ? (text.slice(0, start) + text.slice(end + BLOCK_END.length)).trim() : text.trim();
  return rest ? `${rest}\n\n${block}` : block;
}

/** The switched-off tools with spawn_bot on or off for [kind]; the rest are kept as they are. */
export function withHireTool(disabled: string[] | null, kind: HiringKind): string[] {
  const rest = (disabled ?? []).filter((t) => t !== HIRE_TOOL);
  return kind === "other" ? [...rest, HIRE_TOOL] : rest;
}

/** Applies the hiring rule to every Stick that is not archived; returns how many were changed. */
export async function ensureHiringRule(query: SqlQuery, now: Date = new Date()): Promise<number> {
  const rows = (await query(
    `SELECT id, "spawnKey", description, instructions, "disabledBuiltinTools" FROM bots WHERE "archivedAt" IS NULL`,
    [],
  )) as Row[];
  let changed = 0;
  for (const row of rows) {
    // Onboarding and lesson Sticks have their own fixed tools; leave them alone.
    if ((row.spawnKey ?? "").startsWith(ONBOARDING_SPAWN_KEY) || (row.spawnKey ?? "").startsWith(LESSON_HOST_SPAWN_PREFIX)) continue;
    const kind = hiringKind(row);
    const instructions = withHiring(row.instructions, kind);
    const disabled = withHireTool(row.disabledBuiltinTools, kind);
    const same = instructions === (row.instructions ?? "") && JSON.stringify(disabled) === JSON.stringify(row.disabledBuiltinTools ?? []);
    if (same) continue;
    await query(`UPDATE bots SET instructions = $2, "disabledBuiltinTools" = $3, "updatedAt" = $4 WHERE id = $1`, [row.id, instructions, disabled, now]);
    changed++;
  }
  return changed;
}
