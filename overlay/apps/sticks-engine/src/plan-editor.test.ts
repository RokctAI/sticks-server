import { describe, expect, it } from "vitest";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { MARKET_WATCH_ROLE, marketWatchSpawnKey } from "./market-watch.js";
import { mayEditPlan, planEditor } from "./plan-editor.js";
import { pulsarRequest } from "./pulsar-plugin-docs.js";
import { hiddenStickTools, pluginOn, PULSAR_TOOL_NAMES } from "./stick-tools.js";

const row = (id: string, description: string | null, parentBotId: string | null = null, spawnKey: string | null = null) => ({ id, spawnKey, description, parentBotId });

describe("only the top Stick changes the Plan On A Page (Ray 2026-12-10)", () => {
  it("picks the chief of staff over older Sticks", () => {
    expect(planEditor([row("clerk", "Clerk"), row("cos", "Chief of Staff")])).toBe("cos");
    expect(planEditor([row("clerk", "Clerk"), row("lead", null, null, LEAD_SPAWN_KEY)])).toBe("lead");
  });

  it("falls back to the first Stick the owner made when there is no chief of staff", () => {
    expect(planEditor([row("child", "Clerk", "first"), row("first", "Bookkeeper"), row("second", "Sales")])).toBe("first");
  });

  it("passes over a Stick the platform made for another job, however old (agent queue item 1152)", () => {
    const watch = row("watch", MARKET_WATCH_ROLE, null, marketWatchSpawnKey("s1"));
    expect(planEditor([watch, row("first", "Bookkeeper")])).toBe("first");
    expect(planEditor([watch])).toBeUndefined();
  });

  it("does not count a chief of staff made by another Stick", () => {
    expect(planEditor([row("first", "Bookkeeper"), row("fake", "Chief of staff", "first")])).toBe("first");
  });

  it("answers per calling Stick from its own space", async () => {
    const rows = [row("clerk", "Clerk"), row("cos", "Chief of Staff")];
    const query = async (text: string, values: unknown[] = []) => {
      expect(text).toContain(`me."spaceId" = b."spaceId"`);
      return rows.some((r) => r.id === values[0]) ? rows : [];
    };
    expect(await mayEditPlan(query, "cos")).toBe(true);
    expect(await mayEditPlan(query, "clerk")).toBe(false);
    expect(await mayEditPlan(query, "stranger")).toBe(false);
  });

  it("every Stick can read the plan without an admin switching it on", () => {
    expect(pluginOn("pulsar-plan", new Set())).toBe(true);
    expect(hiddenStickTools(new Set())).not.toContain(PULSAR_TOOL_NAMES[0]);
    expect(pulsarRequest("plan", "get", new URLSearchParams({ doctype: "Vision", name: "V-1" }), {}).path).toBe("/api/resource/Vision/V-1");
  });
});
