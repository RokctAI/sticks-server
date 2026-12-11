import { describe, expect, it } from "vitest";
import { ARCHIVE_DAYS, lifeState, SkillCurator, STALE_DAYS } from "./skill-curator.js";

describe("skill tidy-up", () => {
  it("goes active, then stale, then archived by days unused", () => {
    expect(lifeState(0)).toBe("active");
    expect(lifeState(STALE_DAYS)).toBe("stale");
    expect(lifeState(ARCHIVE_DAYS)).toBe("archived");
  });

  it("archives a long-unused Stick-made skill and marks a quieter one stale", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const now = new Date("2027-06-01T00:00:00Z");
    const ago = (d: number) => new Date(now.getTime() - d * 86_400_000);
    const sql = async (q: string, v: unknown[] = []) => {
      calls.push([q, v]);
      if (q.startsWith("SELECT skill_id")) {
        return [
          { skill_id: "s-old", state: "stale", last_used_at: ago(100) },
          { skill_id: "s-quiet", state: "active", last_used_at: ago(40) },
          { skill_id: "s-busy", state: "active", last_used_at: ago(1) },
        ];
      }
      if (q.includes("DELETE FROM agent_skills")) return [{ id: v[0] }];
      return [];
    };
    const r = await new SkillCurator(sql).pass(now);
    expect(r).toEqual({ stale: 1, archived: 1 });
    expect(calls.some(([q, v]) => q.includes("DELETE FROM agent_skills") && v[0] === "s-old")).toBe(true);
    expect(calls.some(([, v]) => v[0] === "s-busy")).toBe(false);
  });
});
