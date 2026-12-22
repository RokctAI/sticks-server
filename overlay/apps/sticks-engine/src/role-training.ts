// Role training (Ray 2026-12-04: a Stick should be an expert in its role, not "a dummy with tools" you can easily
// fight). A Stick's job decides its training pack (stick-training.ts): the shared expert stance (hold your ground, refuse what
// is unlawful, never do maths in your head) plus each role's procedures and push-back cases, and a country rule set
// (South Africa today) only when the company's country in Pulsar matches (company-locale.ts).
// The pack sits in the Stick's instructions as a marked block, next to the default block (first-boot.ts), so the
// Stick has it on every turn. Content lives in roles/*.md; scripts/build_role_packs.py writes role-packs.generated.ts.
// Behaviour is checked by roles/evals/*.json (tests/test_role_evals.py runs them live when a model key is set).
import { COUNTRY_NAMES, type Locale, UNKNOWN_LOCALE } from "./company-locale.js";
import { MAX_INSTRUCTIONS } from "./first-boot.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ROLE_PACKS, ROLE_STANCE } from "./role-packs.generated.js";

export const ROLE_START = "<!-- sticks-role:start -->";
export const ROLE_END = "<!-- sticks-role:end -->";

/** A Stick may hold several roles ("Accounts User, Sales User"); unknown roles (a tenant's own) get the stance only. */
export function parseRoles(role: unknown): string[] {
  const list = Array.isArray(role) ? role : typeof role === "string" ? role.split(",") : [];
  const out: string[] = [];
  for (const r of list) {
    if (typeof r !== "string") continue;
    const name = r.trim();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/** Countries that have a rule set in at least one pack (roles/*.md "## <code>"). */
export const RULE_SET_COUNTRIES = new Set(Object.values(ROLE_PACKS).flatMap((p) => Object.keys(p.countries)));

/** The line that tells the Stick which country's law applies. */
export function countryLine(locale: Locale): string {
  if (locale.country && RULE_SET_COUNTRIES.has(locale.country) && COUNTRY_NAMES[locale.country]) {
    const cur = locale.currency ? ` Money is in ${locale.currency}.` : "";
    return `Your company is in ${COUNTRY_NAMES[locale.country]}: the ${COUNTRY_NAMES[locale.country]} rules below apply.${cur} Figures in them are as at the 2026 tax year; check current ones at the source.`;
  }
  if (locale.countryName) {
    return `Your company is in ${locale.countryName}. There is no ready-made rule set for ${locale.countryName} here, so never apply another country's law (for example South Africa's). Before acting on tax, payroll, labour, privacy, consumer or company law, look up ${locale.countryName}'s own rule from an official source, name it, and ask the owner when unsure.${locale.currency ? ` Money is in ${locale.currency}.` : ""}`;
  }
  return "Your company's country is not set in Pulsar. Do not assume any country's law: ask the owner which country the company is in (and ask an admin to set it on the Company), and look up that country's rules before acting on tax, payroll, labour, privacy or consumer law.";
}

/** The marked training block for these roles, with the country rule set that matches the company. */
export function roleBlock(roles: string[], locale: Locale = UNKNOWN_LOCALE): string {
  const parts = [ROLE_START, `Your role${roles.length > 1 ? "s" : ""}: ${roles.join(", ") || "not set"}.`, ROLE_STANCE, countryLine(locale)];
  for (const r of roles) {
    const pack = ROLE_PACKS[r];
    if (!pack) continue;
    parts.push(pack.base);
    const local = locale.country ? pack.countries[locale.country] : undefined;
    if (local) parts.push(`${COUNTRY_NAMES[locale.country!]} rules (${r}):\n${local}`);
  }
  const unknown = roles.filter((r) => !ROLE_PACKS[r]);
  if (unknown.length) parts.push(`No ready-made training for ${unknown.join(", ")}: learn this company's way from the owner and your lessons, and apply the stance above.`);
  parts.push(ROLE_END);
  return parts.join("\n");
}

/** Adds or replaces the role block; idempotent. */
export function applyRoleBlock(instructions: string, block: string): string {
  const a = instructions.indexOf(ROLE_START);
  const e = instructions.indexOf(ROLE_END);
  if (a !== -1 && e > a) return instructions.slice(0, a) + block + instructions.slice(e + ROLE_END.length);
  const base = instructions.split(ROLE_START).join("").split(ROLE_END).join("").trimEnd();
  return base ? `${base}\n\n${block}\n` : `${block}\n`;
}

export type RoleTrainingOutcome = "applied" | "unchanged" | "too_long" | "unknown_stick" | "edited_meanwhile";

/**
 * Writes the role block into the Stick's instructions. The update lands only if the instructions are unchanged since
 * they were read, so a concurrent edit wins. A block that would push past the instruction limit is left out (the
 * caller reports it); two or three roles fit easily.
 */
export async function applyRoleTraining(query: SqlQuery, stickId: string, role: unknown, locale: Locale = UNKNOWN_LOCALE): Promise<RoleTrainingOutcome> {
  const rows = (await query(`SELECT instructions FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [stickId])) as Array<{ instructions: string | null }>;
  if (!rows[0]) return "unknown_stick";
  const current = rows[0].instructions ?? "";
  const next = applyRoleBlock(current, roleBlock(parseRoles(role), locale)).trim();
  if (next === current.trim()) return "unchanged";
  if (next.length > MAX_INSTRUCTIONS) return "too_long";
  const done = (await query(`UPDATE bots SET instructions = $2, "updatedAt" = now() WHERE id = $1 AND instructions = $3 RETURNING id`, [stickId, next, current])) as unknown[];
  return done.length ? "applied" : "edited_meanwhile";
}
