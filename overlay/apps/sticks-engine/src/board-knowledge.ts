// What each board member knows (Ray 2026-12-25: "other board members missing knowledge?"). A seat had two or three lines
// (its card, boards.ts) and nothing about how its job is done or which rules count. Its knowledge lives with the skill
// "South African company law" (skills/board-knowledge/): the skill's text is for any Stick that needs it, and its rules
// file holds, for each seat, what counts everywhere and what counts only in that country. So it has a version, the day
// its rules were read and a way back, like every platform skill (platform-skills.ts).
//
// Plain code puts a seat's part in the member's instructions when a sitting is made: no model turn and no extra tool
// call. Each member gets its own part only, and a company in another country never gets South African rules. What only
// some agendas need is a skill the member is told to read for that item alone (credits). A skill that isn't in this
// engine is left out, so no member is sent to look for something that isn't there. The tax calendar comes from the role
// packs (roles/*.md), where bookkeepers have it too, so a date is kept in one place.
import type { Locale } from "./company-locale.js";
import { ROLE_PACKS } from "./role-packs.generated.js";
import { countryLine } from "./role-training.js";
import { PLATFORM_SKILLS } from "./skills.generated.js";

export const BOARD_KNOWLEDGE = "board-knowledge";

export type SeatRules = {
  general: string[];
  /** Only for a company in the skill's country. */
  local?: string[];
  /** Roles whose rules for that country this seat needs too. */
  packs?: string[];
  /** Platform skills to read, each only when it counts. */
  skills?: Array<{ key: string; when: string }>;
};
export type BoardRules = { country: string; every_seat: string[]; seats: Record<string, SeatRules> };

const bullets = (lines: string[]) => lines.map((x) => `- ${x}`).join("\n");

/** One seat's part, "" for a seat that has none (a proxy speaks from its permanent Stick's brief). Pure; tested. */
export function seatKnowledge(
  rules: BoardRules,
  board: string,
  seat: string,
  locale: Locale,
  skills: ReadonlyArray<{ key: string; name: string }> = PLATFORM_SKILLS,
): string {
  const own = rules.seats[`${board}.${seat}`];
  if (!own) return "";
  const parts = [`How you do this seat's work:\n${bullets([...rules.every_seat, ...own.general])}`, countryLine(locale)];
  if (locale.country === rules.country) {
    if (own.local?.length) parts.push(`Rules here:\n${bullets(own.local)}`);
    for (const role of own.packs ?? []) {
      const pack = ROLE_PACKS[role]?.countries[rules.country];
      if (pack) parts.push(pack);
    }
    for (const need of own.skills ?? []) {
      const skill = skills.find((s) => s.key === need.key);
      if (skill) parts.push(`Read the ${skill.name} skill (skill_read) before you speak when ${need.when}. Otherwise leave it out.`);
    }
  }
  return parts.join("\n");
}
