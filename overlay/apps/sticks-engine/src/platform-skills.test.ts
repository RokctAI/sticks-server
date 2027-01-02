import { describe, expect, it } from "vitest";
import { type BuiltinSkill, type PlatformSkill, PlatformSkills, rulesDue, SkillVersionError, skillText } from "./platform-skills.js";
import { PLATFORM_SKILLS } from "./skills.generated.js";

const version = (v: string, body: string, rules: unknown = null) => ({ version: v, date: "2026-12-25", rulesChecked: "2026-12-25", checkEveryDays: 90, changed: "x", body, rules });
const skills: PlatformSkill[] = [{ key: "demo", name: "Demo", description: "A demo", current: "1.1.0", versions: [version("1.0.0", "old way", { limit: 1 }), version("1.1.0", "new way", { limit: 2 })] }];

/** A stand-in for the two tables: enough for what this module asks of them. */
function database(pins: Array<{ skill: string; version: string }> = []) {
  const uses: unknown[][] = [];
  const sql = async (q: string, v: unknown[] = []) => {
    if (q.startsWith("SELECT skill, version FROM sticks_skill_pins")) return pins;
    if (q.startsWith("DELETE FROM sticks_skill_pins")) pins.splice(0, pins.length, ...pins.filter((p) => p.skill !== v[0]));
    if (q.startsWith("INSERT INTO sticks_skill_pins")) {
      pins.splice(0, pins.length, ...pins.filter((p) => p.skill !== v[0]), { skill: String(v[0]), version: String(v[1]) });
    }
    if (q.startsWith("INSERT INTO sticks_skill_uses")) uses.push(v);
    return [];
  };
  return { sql, pins, uses };
}

describe("platform skills have versions", () => {
  it("puts the current version in the engine's list, beside the skills that are there", async () => {
    const builtins: BuiltinSkill[] = [{ name: "Sticks", description: "d", content: "c" }];
    await new PlatformSkills(database().sql, builtins, skills).start();
    expect(builtins.map((b) => b.name)).toEqual(["Sticks", "Demo"]);
    expect(builtins[1]!.content).toContain("new way");
    expect(builtins[0]!.content).toBe("c");
  });

  it("goes back to an older version at once, text and rules together, and still after a restart", async () => {
    const db = database();
    const builtins: BuiltinSkill[] = [];
    const one = new PlatformSkills(db.sql, builtins, skills);
    await one.start();
    expect(await one.use("demo", "1.0.0", "the new limit is wrong")).toBe("1.0.0");
    expect(builtins.length).toBe(1);
    expect(builtins[0]!.content).toContain("old way");
    expect(one.active("demo").rules).toEqual({ limit: 1 });

    const afterRestart: BuiltinSkill[] = [];
    const two = new PlatformSkills(db.sql, afterRestart, skills);
    await two.start();
    expect(afterRestart[0]!.content).toContain("old way");
    expect(two.overview("2026-12-26")[0]).toMatchObject({ version: "1.0.0", current: "1.1.0", switched_back: true, due: false });
    expect(await two.use("demo", null)).toBe("1.1.0");
    expect(afterRestart[0]!.content).toContain("new way");
    expect(db.pins).toEqual([]);
  });

  it("refuses a version or a skill that is not there, and changes nothing", async () => {
    const db = database();
    const builtins: BuiltinSkill[] = [];
    const s = new PlatformSkills(db.sql, builtins, skills);
    await s.start();
    for (const [key, v] of [["demo", "9.0.0"], ["other", "1.0.0"]] as const) {
      let refused: unknown;
      await s.use(key, v).catch((e) => (refused = e));
      expect(refused instanceof SkillVersionError).toBe(true);
    }
    expect(builtins[0]!.content).toContain("new way");
    expect(db.pins).toEqual([]);
  });

  it("a pin on a version that left the engine counts for nothing", async () => {
    const s = new PlatformSkills(database([{ skill: "demo", version: "0.9.0" }]).sql, [], skills);
    await s.start();
    expect(s.active("demo").version).toBe("1.1.0");
  });

  it("notes the version in use with the run that read it, and any other skill by its name alone", async () => {
    const db = database();
    const s = new PlatformSkills(db.sql, [], skills);
    await s.start();
    await s.used({ name: "Grill Me", spaceId: "sp", botId: "b", threadId: "t", runId: "r0" });
    await s.used({ name: "demo", spaceId: "sp", botId: "b", threadId: "t", runId: "r1" });
    await s.use("demo", "1.0.0");
    await s.used({ name: "Demo", spaceId: "sp", botId: "b", runId: "r2" });
    expect(db.uses.map((v) => v.slice(1))).toEqual([
      ["engine/Grill Me", "", "sp", "b", "t", "r0"],
      ["demo", "1.1.0", "sp", "b", "t", "r1"],
      ["demo", "1.0.0", "sp", "b", null, "r2"],
    ]);
    await s.made("demo", "1.0.0", { spaceId: "sp", botId: "b", threadId: "t" }, "form.pdf");
    expect(db.uses[3]!.slice(1)).toEqual(["demo", "1.0.0", "sp", "b", "t", "form.pdf"]);
  });

  it("a rules check is due after its days, not before", () => {
    const v = { rulesChecked: "2026-12-25", checkEveryDays: 90 };
    expect(rulesDue(v, "2027-03-24")).toBe(false);
    expect(rulesDue(v, "2027-03-25")).toBe(true);
  });

  it("a Stick never reads a version number, a check date or what changed", () => {
    for (const s of PLATFORM_SKILLS) for (const v of s.versions) {
      const text = skillText(s, v);
      expect(text).not.toContain(v.version);
      expect(text).not.toContain(v.rulesChecked);
      expect(text).toContain(`name: "${s.name}"`);
    }
  });
});
