import { describe, expect, it } from "vitest";
import { RELIABILITY_ENGINEER_SPAWN_KEY, bugPrompt, signalsFrom, wakeReliabilityEngineer } from "./reliability-engineer-stick.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";

function fakeDb(withLead: boolean) {
  const bots: Array<Record<string, unknown>> = withLead ? [{ id: "lead", spaceId: "s", userId: "u", spawnKey: LEAD_SPAWN_KEY }] : [];
  const routines: unknown[][] = [];
  const query = async (text: string, params: unknown[] = []) => {
    if (text.startsWith("SELECT") && text.includes("FROM bots")) return bots.filter((b) => b.spawnKey === params[0]);
    if (text.includes("INSERT INTO bots")) bots.push({ id: params[0], spaceId: params[1], userId: params[2], spawnKey: params[7] });
    if (text.includes("INSERT INTO routines")) routines.push(params);
    return [];
  };
  return { query, bots, routines };
}

describe("reliability engineer Stick (woken only by new errors)", () => {
  it("is made beside the lead and woken once", async () => {
    const db = fakeDb(true);
    const woke: string[] = [];
    const id = await wakeReliabilityEngineer(db.query as never, signalsFrom({ signals: [{ method: "sticks/android:rpc models/list", error: "RemoteError (500)" }] }), "UTC", async (r) => woke.push(r));
    expect(id).toBeDefined();
    expect(woke).toEqual([id]);
    expect(db.bots.filter((b) => b.spawnKey === RELIABILITY_ENGINEER_SPAWN_KEY)).toHaveLength(1);
    expect(String(db.routines[0]?.[5])).toContain("rpc models/list");
  });

  it("waits for the lead and ignores bad input", async () => {
    const db = fakeDb(false);
    expect(await wakeReliabilityEngineer(db.query as never, signalsFrom({ signals: [{ method: "x", error: "y" }] }), "UTC", async () => 0)).toBeUndefined();
    expect(signalsFrom({ signals: [{ method: 1 }] })).toEqual([]);
    expect(bugPrompt([])).toContain("New kinds of error");
  });
});
