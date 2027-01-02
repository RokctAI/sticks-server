// Platform skills with versions (Ray 2026-12-25: "Should skills be versioned?"). A skill that Sticks Platforms writes
// (skills/*/ in this repo) has a version, the day its rules were last read at the source, and what changed. Owners
// never see any of it. This module
//   - puts the version in use into the engine's built-in skill list, so every Stick finds it like any built-in skill;
//   - keeps a way back: an older version can be switched on at once, with no release (operator call, engine secret);
//   - notes which version a Stick used in which run (patch 0108 tells us; any other skill by its name alone, patch 0172) and what plain code made with it, so work
//     done with a wrong rule can be found again. No answer of the owner is kept here, only ids, the version and a name.
// scripts/skills_due.py turns an overdue rules check into an item on the work queue.
import { randomUUID } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";
import { withoutPrivate } from "./private-details.js";
import { PLATFORM_SKILLS } from "./skills.generated.js";

export type SkillVersion = {
  version: string;
  date: string;
  rulesChecked: string;
  checkEveryDays: number;
  changed: string;
  body: string;
  /** The numbers and forms plain code works with (bbbee.ts), so a skill and its rules always move together. */
  rules: unknown;
};
export type PlatformSkill = { key: string; name: string; description: string; current: string; versions: SkillVersion[] };
/** One entry of the engine's built-in skill list (packages/adapters builtin-skills.prompt.ts). */
export type BuiltinSkill = { name: string; description: string; content: string };

export const SKILL_VERSION_SQL = [
  `CREATE TABLE IF NOT EXISTS sticks_skill_pins (
    skill text PRIMARY KEY,
    version text NOT NULL,
    why text NOT NULL DEFAULT '',
    pinned_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS sticks_skill_uses (
    id text PRIMARY KEY,
    skill text NOT NULL,
    version text NOT NULL,
    space_id text NOT NULL,
    bot_id text NOT NULL,
    thread_id text,
    run_id text,
    made text,
    used_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sticks_skill_uses_run ON sticks_skill_uses (run_id, skill, version) WHERE run_id IS NOT NULL AND made IS NULL`,
  `CREATE INDEX IF NOT EXISTS sticks_skill_uses_version ON sticks_skill_uses (skill, version, used_at)`,
];

export class SkillVersionError extends Error {}

/** Whole days between two days written as YYYY-MM-DD. */
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** Whether a version's rules are due for a check on `today` (YYYY-MM-DD). Pure; same rule as scripts/skills_due.py. */
export const rulesDue = (v: Pick<SkillVersion, "rulesChecked" | "checkEveryDays">, today: string) => daysBetween(v.rulesChecked, today) >= v.checkEveryDays;

/** How a skill that isn't ours stands in sticks_skill_uses: where it came from and its name, with no version. */
const ENGINE = "engine/";
const BUSINESS = "business/";

/** A row of sticks_skill_uses as a person reads it. Pure; tested. */
export function usedSkill(skill: string, version: string, skills: readonly PlatformSkill[] = PLATFORM_SKILLS): { name: string; version: string; from: "sticks" | "engine" | "business"; key?: string } {
  if (skill.startsWith(BUSINESS)) return { name: withoutPrivate(skill.slice(BUSINESS.length)), version: "", from: "business" };
  if (skill.startsWith(ENGINE)) return { name: skill.slice(ENGINE.length), version: "", from: "engine" };
  return { name: skills.find((s) => s.key === skill)?.name ?? skill, version, from: "sticks", key: skill };
}

export type SkillUse = { own?: boolean; name: string; spaceId: string; botId: string; threadId?: string; runId: string };

export class PlatformSkills {
  private readonly pins = new Map<string, string>();
  private readonly sql: SqlQuery;
  private readonly builtins: BuiltinSkill[];
  private readonly skills: readonly PlatformSkill[];

  /** `builtins` is the engine's own list: this module adds to it and changes only its own entries. */
  constructor(sql: SqlQuery, builtins: BuiltinSkill[], skills: readonly PlatformSkill[] = PLATFORM_SKILLS) {
    this.sql = sql;
    this.builtins = builtins;
    this.skills = skills;
  }

  /** Makes the tables, reads what was switched back, and puts every skill in the list. */
  async start(): Promise<void> {
    for (const q of SKILL_VERSION_SQL) await this.sql(q, []);
    const rows = (await this.sql(`SELECT skill, version FROM sticks_skill_pins`, [])) as Array<{ skill: string; version: string }>;
    for (const r of rows) this.pins.set(r.skill, r.version);
    for (const s of this.skills) this.put(s);
  }

  private find(key: string): PlatformSkill {
    const skill = this.skills.find((s) => s.key === key);
    if (!skill) throw new SkillVersionError(`There is no skill ${key}.`);
    return skill;
  }

  /** The version in use: the one switched back to, else the skill's current one. A pin on a version that is gone counts for nothing. */
  active(key: string): SkillVersion {
    const skill = this.find(key);
    const pinned = this.pins.get(key);
    return skill.versions.find((v) => v.version === pinned) ?? skill.versions.find((v) => v.version === skill.current)!;
  }

  private put(skill: PlatformSkill): void {
    const entry: BuiltinSkill = { name: skill.name, description: skill.description, content: skillText(skill, this.active(skill.key)) };
    const at = this.builtins.findIndex((b) => b.name.toLowerCase() === skill.name.toLowerCase());
    if (at === -1) this.builtins.push(entry);
    else this.builtins[at] = entry;
  }

  /** The way back: uses `version` from now on, for every Stick; null goes back to the skill's current version. */
  async use(key: string, version: string | null, why = ""): Promise<string> {
    const skill = this.find(key);
    if (version === null) {
      await this.sql(`DELETE FROM sticks_skill_pins WHERE skill = $1`, [key]);
      this.pins.delete(key);
    } else {
      if (!skill.versions.some((v) => v.version === version)) throw new SkillVersionError(`${skill.name} has no version ${version}.`);
      await this.sql(
        `INSERT INTO sticks_skill_pins (skill, version, why) VALUES ($1, $2, $3)
         ON CONFLICT (skill) DO UPDATE SET version = EXCLUDED.version, why = EXCLUDED.why, pinned_at = now()`,
        [key, version, why.slice(0, 500)],
      );
      this.pins.set(key, version);
    }
    this.put(skill);
    return this.active(key).version;
  }

  /** A run read this skill (patches 0108 and 0172). One that isn't ours is noted by its name; a second read in the same run adds nothing. */
  async used(use: SkillUse): Promise<void> {
    // A business can give a skill of its own the name of one of ours.
    const skill = use.own ? undefined : this.skills.find((s) => s.name.toLowerCase() === use.name.toLowerCase());
    const [key, version] = skill ? [skill.key, this.active(skill.key).version] : [`${use.own ? BUSINESS : ENGINE}${use.name.trim().slice(0, 80)}`, ""];
    await this.sql(
      `INSERT INTO sticks_skill_uses (id, skill, version, space_id, bot_id, thread_id, run_id) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [randomUUID(), key, version, use.spaceId, use.botId, use.threadId ?? null, use.runId],
    );
  }

  /** Plain code made something by this skill's rules: `made` is the file's name, never what is in it. */
  async made(key: string, version: string, by: { spaceId: string; botId: string; threadId: string }, made: string): Promise<void> {
    await this.sql(
      `INSERT INTO sticks_skill_uses (id, skill, version, space_id, bot_id, thread_id, made) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [randomUUID(), key, version, by.spaceId, by.botId, by.threadId, made.slice(0, 200)],
    );
  }

  /** What a version says, for our support to check an answer against (stick-help.ts). */
  says(key: string, version: string): string | undefined {
    return this.skills.find((s) => s.key === key)?.versions.find((v) => v.version === version)?.body;
  }

  /** What was done with one version: files made by plain code, and files a run saved after it read the skill. */
  async work(key: string, version: string): Promise<Array<{ space_id: string; bot_id: string; thread_id: string | null; run_id: string | null; made: string | null; used_at: Date | string }>> {
    this.find(key);
    return (await this.sql(
      `SELECT u.space_id, u.bot_id, u.thread_id, u.run_id, COALESCE(u.made, a.name) AS made, u.used_at
         FROM sticks_skill_uses u LEFT JOIN artifacts a ON a."runId" = u.run_id AND u.made IS NULL
        WHERE u.skill = $1 AND u.version = $2 ORDER BY u.used_at DESC LIMIT 1000`,
      [key, version],
    )) as never;
  }

  /** For whoever runs the platform: every skill, its version in use and whether its rules are due for a check. */
  overview(today: string): Array<{ skill: string; name: string; version: string; current: string; switched_back: boolean; rules_checked: string; due: boolean; versions: Array<{ version: string; date: string; changed: string }> }> {
    return this.skills.map((s) => {
      const v = this.active(s.key);
      return {
        skill: s.key,
        name: s.name,
        version: v.version,
        current: s.current,
        switched_back: v.version !== s.current,
        rules_checked: v.rulesChecked,
        due: rulesDue(v, today),
        versions: s.versions.map(({ version, date, changed }) => ({ version, date, changed })),
      };
    });
  }
}

/** What a Stick reads: the engine's own skill file shape, with no version in it. */
export function skillText(skill: Pick<PlatformSkill, "name" | "description">, version: Pick<SkillVersion, "body">): string {
  return `---\nname: ${JSON.stringify(skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${version.body}\n`;
}
