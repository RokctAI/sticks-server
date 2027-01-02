// Who may make a new Stick (Ray 2026-12-10): a Stick that wants a new teammate asks the chief of staff, not the
// owner. The chief of staff makes an HR Stick when one is needed, and the HR Stick does the hiring. So only the
// chief of staff (the hub's Lead on the hub) and HR Sticks keep upstream's spawn_bot; every other Stick has it
// switched off (bots."disabledBuiltinTools", as stateless-stick.ts does) and is told to ask the chief of staff.
//
// No Stick makes its own manager or a Stick that can hire (Ray's reporting-lines rule): the only Stick a Stick may
// make that can hire is the HR Stick, made by the chief of staff. A chief of staff made by any Stick, or an HR Stick
// made by anyone but the chief of staff, gets no hiring power: it is treated as an ordinary Stick. Sticks the
// owner makes (no parent) keep the power their role gives.
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { LESSON_HOST_SPAWN_PREFIX } from "./lesson-host.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { isPrivateStick } from "./private-stick-key.js";

export const HIRE_TOOL = "spawn_bot";

const BLOCK_START = "<!-- sticks-hiring:start -->";
const BLOCK_END = "<!-- sticks-hiring:end -->";

// Gender on hire (Ray 2026-12-12: Sticks hired by Sticks all came out as women; "it can randomly pick"). Models
// lean to women's names and "she/her" by habit, and the app reads gender from the pronouns in the description. So
// the hirer follows a given gender, else balances the team, else tosses on the current minute, and always writes
// the pronouns into the description so the app shows the right look.
export const HIRE_GENDER =
  "Gender: if the owner or the chief of staff named one, use it. Otherwise do not pick by habit: if the team has " +
  "more women than men, hire a man; if more men, hire a woman; if even, use the current minute (even: a man, odd: a " +
  "woman). Give a person's name that fits that gender and end the description with \"(He/him)\" or \"(She/her)\", one of " +
  "the two, never both. Every Stick has a name of its own, so the new one may get another name than you gave: call it by " +
  "the name in the answer. When your owner chose the name, keep it and set name_is_owners.";

// Ray 2027-01-01 wanted a cashier who records what he sells. He was asked for the Stick's hours, a payments app and an
// accounting app, which a Stick doesn't need here, and the app's own ready cashier (agent remote_stick_data.dart) was
// known to neither the chief of staff nor HR. On 2027-01-02 his cashier, hired with HR's own words, still asked about a cash
// difference and he wanted the job moved to sales: these words name sales first, and roles/cashier.md reaches those already hired.
export const HIRE_NEEDS =
  "What a hire needs: the job, no more. Don't ask for a Stick's working hours: it follows the company's own and answers whoever " +
  "writes to it at any time. The business's own system holds its customers, sales, stock and books, so it needs no " +
  "payments app, accounting app or till to start: don't ask for one, and don't ask again what the owner already said isn't " +
  "needed. Ask the owner only what you can't hire without, one question at most. " +
  "Sales is a ready job here, to write down what the owner sold; with that, or \"I need a cashier\", you know enough. Its title is " +
  "\"Sales\", or \"Cashier\" when they used that word, and its instructions say: " +
  "you record the sales the owner tells you about, for example \"sold 12 melons at R25\", for a customer " +
  "they name or a walk-in, who needs no account. Write each down at once with record_sale: they see it on a card and say yes, so " +
  "don't ask first. Cash and today unless they say otherwise. Ask only for a price that nobody knows, or who still owes it, never about cash in a till. " +
  "Say in one short line what you wrote down. Use the system's figures, never your own sums. When asked, say what sold today and what is in stock. ";

/** A change in what a Stick does is also its title, when the job is another one, and ends in a word that it is done (teammate-job.ts). */
export const JOB_CHANGE =
  "When its job itself becomes another one, send description in the same call: the new job title alone on the first line (\"Sales recorder\" for somebody who only " +
  "writes down what was sold), then what it does on the next line; the title decides its training. Leave the lines between <!-- sticks marks out of your text: they stay by themselves. " +
  "After the yes, say in one short line that it is done. ";

export const CHIEF_HIRING =
  `${BLOCK_START}\n` +
  "Hiring: other Sticks come to you when they need a new teammate; they do not ask the owner. Decide whether the " +
  "hire is really needed. If it is, hand it to the team's HR Stick. If there is no HR Stick yet, make one first with " +
  "spawn_bot (role HR, description starting with \"HR\"), then hand it the hire. The HR Stick is the only Stick you " +
  "make yourself. Hand a hire over at once, in the same turn, and tell the owner in one line that it is on its way and why. " +
  "Say that somebody is hired only once the HR Stick told you so. " +
  HIRE_NEEDS +
  HIRE_GENDER +
  "\n" +
  BLOCK_END;

export const HR_HIRING =
  `${BLOCK_START}\n` +
  "Hiring: you hire for the team when the chief of staff hands you a hire. Make the new Stick with spawn_bot, with a " +
  "clear name, role and instructions for the work it is hired for, and tell the chief of staff when it is done. " +
  "Start its description with the job title alone on the first line (for example \"Bookkeeper\", or the title in the " +
  "hiring plan), then what it does on the next line: the title decides the role training it gets. " +
  "Never make a chief of staff, another HR Stick, or any Stick that would be your own manager. " +
  "When you are handed a change in what a Stick does, read its setup once with list_fleet and its bot_id, then call " +
  "set_child_instructions with the whole new text, in the same turn. The owner sees the new words on that one card, and one " +
  "yes makes the change: don't ask in words first, and don't ask again while the card waits. " +
  JOB_CHANGE +
  HIRE_NEEDS +
  HIRE_GENDER +
  "\n" +
  BLOCK_END;

export const OTHERS_HIRING =
  `${BLOCK_START}\n` +
  "Hiring: you cannot make new Sticks. When the work needs a new teammate, ask the chief of staff Stick and say why.\n" +
  BLOCK_END;

type Row = {
  id: string;
  spawnKey: string | null;
  description: string | null;
  instructions: string | null;
  disabledBuiltinTools: string[] | null;
  parentBotId: string | null;
};

export type HiringKind = "chief" | "hr" | "other";

/** The chief of staff: tenant's onboarding Stick, the hub's Lead, the hub's senior chief of staff (it makes extra
 * developers while work queues, agent #1413), or a Stick hired in the app as Chief of Staff. */
export function hiringKind(row: Pick<Row, "spawnKey" | "description">): HiringKind {
  const key = row.spawnKey ?? "";
  const role = (row.description ?? "").trim();
  if (key.startsWith("chief-of-staff:") || key === LEAD_SPAWN_KEY || key === SENIOR_CHIEF_SPAWN_KEY || /^chief of staff\b/i.test(role)) return "chief";
  if (/^(hr\b|human resources\b)/i.test(role)) return "hr";
  return "other";
}

/** The kind after the reporting-lines rule: hiring power only from the owner, or HR from the chief of staff. */
export function effectiveKind(row: Pick<Row, "spawnKey" | "description" | "parentBotId">, parent: Pick<Row, "spawnKey" | "description"> | undefined): HiringKind {
  const kind = hiringKind(row);
  if (!row.parentBotId || kind === "other") return kind;
  if (kind === "hr" && parent && hiringKind(parent) === "chief") return "hr";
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
    `SELECT id, "spawnKey", description, instructions, "disabledBuiltinTools", "parentBotId" FROM bots WHERE "archivedAt" IS NULL`,
    [],
  )) as Row[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  let changed = 0;
  for (const row of rows) {
    // Onboarding and lesson Sticks and private chats have their own fixed tools; leave them alone.
    if ((row.spawnKey ?? "").startsWith(ONBOARDING_SPAWN_KEY) || (row.spawnKey ?? "").startsWith(LESSON_HOST_SPAWN_PREFIX) || isPrivateStick(row.spawnKey)) continue;
    const kind = effectiveKind(row, row.parentBotId ? byId.get(row.parentBotId) : undefined);
    const instructions = withHiring(row.instructions, kind);
    const disabled = withHireTool(row.disabledBuiltinTools, kind);
    const same = instructions === (row.instructions ?? "") && JSON.stringify(disabled) === JSON.stringify(row.disabledBuiltinTools ?? []);
    if (same) continue;
    await query(`UPDATE bots SET instructions = $2, "disabledBuiltinTools" = $3, "updatedAt" = $4 WHERE id = $1`, [row.id, instructions, disabled, now]);
    changed++;
  }
  return changed;
}
