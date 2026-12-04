import { describe, expect, it } from "vitest";
import { ensureOnboardingStick, ONBOARDING_SPAWN_KEY, removeOnboardingStick } from "./onboarding-stick.js";

describe("Onboarding Stick", () => {
  it("is made once, in the default space, owned by the given user", async () => {
    const bots: unknown[][] = [];
    const query = async (sql: string, values: unknown[] = []) => {
      if (sql.includes("FROM bots")) return bots.length ? [{ id: bots[0]![0] }] : [];
      if (sql.includes("FROM spaces")) return [{ id: "space-1" }];
      if (sql.startsWith("INSERT INTO bots")) bots.push(values);
      return [];
    };
    const first = await ensureOnboardingStick(query, "user-1");
    const second = await ensureOnboardingStick(query, "user-2");
    expect(second).toBe(first);
    expect(bots).toHaveLength(1);
    expect(bots[0]![1]).toBe("space-1");
    expect(bots[0]![2]).toBe("user-1");
    expect(bots[0]![7]).toBe(ONBOARDING_SPAWN_KEY);
  });

  it("waits when the tenant has no space yet", async () => {
    expect(await ensureOnboardingStick(async () => [], "u")).toBeUndefined();
  });
});

describe("Onboarding Stick removal", () => {
  it("deletes the Stick and its engine rows after finish", async () => {
    const deletes: string[] = [];
    const query = async (sql: string) => {
      if (sql.startsWith("SELECT id FROM bots")) return [{ id: "stick-1" }];
      if (sql.includes("to_regclass")) return [{ ok: true }];
      if (sql.startsWith("DELETE")) deletes.push(sql.split(" ")[2]!);
      return [];
    };
    expect(await removeOnboardingStick(query)).toBe(true);
    expect(deletes).toEqual(["sticks_pulsar_tokens", "sticks_keep_going", "sticks_credit_paused", "bots"]);
  });

  it("does nothing when there is no Onboarding Stick", async () => {
    expect(await removeOnboardingStick(async () => [])).toBe(false);
  });
});
