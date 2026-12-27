import { describe, expect, it } from "vitest";
import { ensureStickSetup, teamComputerKeys } from "./stick-setup.js";

describe("Stick setup", () => {
  it("uses upstream's team computer keys", () => {
    const keys = teamComputerKeys("space-1", "hub/Administrator");
    expect(keys.scopeKey).toBe("team:space-1:hub/Administrator");
    expect(keys.homeKey).toMatch(/^team-[0-9a-f]{32}$/);
  });

  it("adds the thread, the team computer and links the Stick, each only when missing", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const query = async (sql: string, values: unknown[] = []) => {
      calls.push([sql, values]);
      return [];
    };
    await ensureStickSetup(query, { id: "b1", spaceId: "s1", userId: "u1" }, new Date(0), {});
    expect(calls.map(([sql]) => sql.trim().split(/\s+/).slice(0, 3).join(" "))).toEqual([
      "INSERT INTO threads",
      "INSERT INTO computers",
      'UPDATE bots SET',
    ]);
    expect(calls[0]![0]).toContain('ON CONFLICT ("botId") DO NOTHING');
    // A computer has two keys; naming one makes the other fail when two ask at the same moment.
    expect(calls[1]![0]).toContain("ON CONFLICT DO NOTHING");
    expect(calls[1]![1]).toContain("docker");
    expect(calls[2]![0]).toContain('"computerId" IS NULL');
  });
});
