import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createLessonHost } from "./lesson-host.js";
import { ensureOnboardingStick } from "./onboarding-stick.js";
import { STATELESS_DISABLED_TOOLS } from "./stateless-stick.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("stateless Sticks", () => {
  it("switch off only tools that exist upstream", () => {
    const upstream = readFileSync(join(here, "../../../packages/contracts/src/bots/builtin-tools.ts"), "utf8");
    expect(STATELESS_DISABLED_TOOLS.filter((t) => !upstream.includes(`"${t}"`))).toEqual([]);
  });

  it("the Onboarding Stick and a lesson host are made without memory or note tools", async () => {
    const inserted: unknown[][] = [];
    const query = async (sql: string, values: unknown[] = []) => {
      if (sql.includes("FROM spaces")) return [{ id: "space-1" }];
      if (sql.startsWith("INSERT INTO bots")) inserted.push(values);
      return [];
    };
    await ensureOnboardingStick(query, "u");
    await createLessonHost(query, { spaceId: "s", userId: "u", lessonRunId: "r1", lessonTitle: "T" });
    for (const values of inserted) {
      const tools = values.find(Array.isArray) as string[];
      expect(tools).toEqual(expect.arrayContaining(["save_memory", "remember", "scratchpad_add", "read_history"]));
    }
    expect(inserted).toHaveLength(2);
  });
});
