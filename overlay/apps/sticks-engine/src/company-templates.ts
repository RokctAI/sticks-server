// Company templates (Ray 2026-12-10): a ready-made team for a kind of business that runs well with Sticks. The owner
// picks one; nothing creates Sticks on its own. The pick goes into the chief of staff Stick's instructions as a marked
// block, which it uses as a hiring plan: it asks HR (only the chief of staff and HR make Sticks, #215) to hire one role
// at a time when there is work for it. Content lives in company-templates/*.md; scripts/build_company_templates.py
// writes company-templates.generated.ts.
import { MAX_INSTRUCTIONS } from "./first-boot.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { COMPANY_TEMPLATES, type CompanyTemplate, type ReadyTemplate } from "./company-templates.generated.js";

export const COMPANY_START = "<!-- sticks-company:start -->";
export const COMPANY_END = "<!-- sticks-company:end -->";

export function findCompanyTemplate(id: string): CompanyTemplate | undefined {
  return COMPANY_TEMPLATES.find((t) => t.id === id);
}

/** The list a picker or the chief of staff shows the owner: id, name and one-line summary, no team detail. */
/** The templates that somebody can start a business from: their team comes at once (business-template.ts). */
export type StartTemplate = CompanyTemplate & { ready: ReadyTemplate };
export const startTemplates = (): StartTemplate[] => COMPANY_TEMPLATES.filter((t): t is StartTemplate => t.ready !== undefined);
export const findStartTemplate = (id: string): StartTemplate | undefined => startTemplates().find((t) => t.id === id);

const list = (items: readonly string[]) => items.map((i) => `- ${i}`);

/** What the chief of staff of a business that was started from a template always keeps in mind. The rest is in its plan. */
export function startBlock(t: StartTemplate): string {
  const here = t.team.slice(1).filter((r) => r.starts);
  const later = t.team.slice(1).filter((r) => !r.starts);
  return [
    COMPANY_START,
    `This business was started from a template that its owner chose: ${t.name}. ${t.summary}`,
    `You run it: you are the one who ${t.team[0]!.duties}. The whole plan is ${COMPANY_PLAN_PATH} in your memory; read it before you plan work or hire.`,
    `Your team is here already: ${here.map((r) => r.title).join(", ")}. These join later, one at a time, when there is real work for them and the owner said yes: ${later.map((r) => r.title).join(", ")}. HR hires them; make the HR Stick first if there is none. Every Stick shares the plan's credits.`,
    `First questions stand in that plan. Ask the owner those before any other question about the business, one in each message, and keep the answers in your memory. The first one is: ${t.ready.questions[0]} What they answer here is never asked again in other words.`,
    "Always ask the owner first about:",
    ...list(t.ready.askFirst),
    "- what stands in the plan under The owner keeps",
    "Never:",
    ...list(t.ready.never),
    COMPANY_END,
  ].join("\n");
}

/** The whole plan of such a template, for the chief's memory. */
export function startPlanDocument(t: StartTemplate): string {
  return [
    `# ${t.name}`,
    t.summary,
    "## First questions",
    ...list(t.ready.questions),
    "## The team",
    ...t.team.map((r) => `- ${r.title} (Pulsar role: ${r.role}), reports to the ${r.reportsTo}: ${r.duties}.${r.starts || r === t.team[0] ? " Starts on the first day." : " Joins when there is work for it."}`),
    "## Regular work",
    ...list(t.routines),
    "## The first 30 days",
    ...list(t.ready.days),
    "## Apps to suggest the owner connects",
    `${t.plugins.join(", ")}.`,
    "## The owner keeps",
    `${t.ownerKeeps}.`,
  ].join("\n");
}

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

/** The plan that the owner chose, in the chief of staff's memory: written by the chief, or with the team (startPlanDocument). */
export const COMPANY_PLAN_PATH = "company-plan.md";

/** Memory file with every template's full plan, written into the chief of staff's own memory at finish. */
export const COMPANY_TEMPLATES_PATH = "company-templates.md";

/** Every template as one readable document (the chief of staff reads it when the owner asks about one). */
export function companyTemplatesDocument(): string {
  return COMPANY_TEMPLATES.map((t) => companyBlock(t).split("\n").slice(1, -1).join("\n").replace("Company template the owner chose: ", "Template: ")).join("\n\n");
}

/**
 * The short offer the chief of staff keeps in its instructions: the owner picks a template in chat, no screen needed.
 * The pick is the owner's; the chief of staff only follows it as a hiring plan.
 */
export function companyOfferText(): string {
  const names = COMPANY_TEMPLATES.map((t) => t.name).join(", ");
  return (
    `Company templates: if this is a business (not a personal "My life" account) and the owner has no team yet, offer ` +
    `once, in one short message, a ready-made team for their kind of business: ${names}. Full plans are in ` +
    `${COMPANY_TEMPLATES_PATH} in your memory. Never pick one for them. When the owner chooses one, save the chosen ` +
    `plan to ${COMPANY_PLAN_PATH} in your memory and follow it as your hiring plan: HR first, then one role at a time when ` +
    `there is real work for it. They can say no, or change it later.`
  );
}
