// Company templates (Ray 2026-12-10): a ready-made team for a kind of business that runs well with Sticks. The owner
// picks one; nothing creates Sticks on its own. The pick goes into the chief of staff Stick's instructions as a marked
// block, which it uses as a hiring plan: it asks HR (only the chief of staff and HR make Sticks, #215) to hire one role
// at a time when there is work for it. Content lives in company-templates/*.md; scripts/build_company_templates.py
// writes company-templates.generated.ts.
import { MAX_INSTRUCTIONS } from "./first-boot.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { COMPANY_TEMPLATES, type CompanyTemplate } from "./company-templates.generated.js";

export const COMPANY_START = "<!-- sticks-company:start -->";
export const COMPANY_END = "<!-- sticks-company:end -->";

export function findCompanyTemplate(id: string): CompanyTemplate | undefined {
  return COMPANY_TEMPLATES.find((t) => t.id === id);
}

/** The list a picker or the chief of staff shows the owner: id, name and one-line summary, no team detail. */
export function companyTemplateList(): Array<{ id: string; name: string; summary: string; roles: number }> {
  return COMPANY_TEMPLATES.map((t) => ({ id: t.id, name: t.name, summary: t.summary, roles: t.team.length }));
}

/** The marked hiring-plan block for the chief of staff. */
export function companyBlock(t: CompanyTemplate): string {
  const hires = t.team.slice(1).map((r) => `- ${r.title} (Pulsar role: ${r.role}), reports to the ${r.reportsTo}: ${r.duties}.`);
  return [
    COMPANY_START,
    `Company template the owner chose: ${t.name}. ${t.summary}`,
    "You are the chief of staff. Use this as your hiring plan, not a list to create at once. Make the HR Stick first if there is none. Then ask HR for one role at a time, only when there is real work for it, and tell the owner in one line who joined and why. Skip a role the owner already has a person or a Stick for. Every Stick shares the plan's credits, so never talk about a price per Stick.",
    "Team:",
    ...hires,
    `Plugins to suggest the owner connects: ${t.plugins.join(", ")}.`,
    "Starter routines (set each up with its owner Stick once that Stick exists):",
    ...t.routines.map((r) => `- ${r}`),
    `The owner keeps: ${t.ownerKeeps}. Never let a Stick do these without the owner's yes.`,
    COMPANY_END,
  ].join("\n");
}

/** Adds or replaces the company block; idempotent. */
export function applyCompanyBlock(instructions: string, block: string): string {
  const a = instructions.indexOf(COMPANY_START);
  const e = instructions.indexOf(COMPANY_END);
  if (a !== -1 && e > a) return instructions.slice(0, a) + block + instructions.slice(e + COMPANY_END.length);
  const base = instructions.trimEnd();
  return base ? `${base}\n\n${block}\n` : `${block}\n`;
}

export type CompanyTemplateOutcome = "applied" | "unchanged" | "unknown_template" | "too_long" | "unknown_stick" | "edited_meanwhile";

/** Writes the chosen template into the chief of staff's instructions. A concurrent edit wins (compare-and-set). */
export async function applyCompanyTemplate(query: SqlQuery, chiefOfStaffId: string, templateId: string): Promise<CompanyTemplateOutcome> {
  const t = findCompanyTemplate(templateId);
  if (!t) return "unknown_template";
  const rows = (await query(`SELECT instructions FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [chiefOfStaffId])) as Array<{ instructions: string | null }>;
  if (!rows[0]) return "unknown_stick";
  const current = rows[0].instructions ?? "";
  const next = applyCompanyBlock(current, companyBlock(t)).trim();
  if (next === current.trim()) return "unchanged";
  if (next.length > MAX_INSTRUCTIONS) return "too_long";
  const done = (await query(`UPDATE bots SET instructions = $2, "updatedAt" = now() WHERE id = $1 AND instructions = $3 RETURNING id`, [chiefOfStaffId, next, current])) as unknown[];
  return done.length ? "applied" : "edited_meanwhile";
}
