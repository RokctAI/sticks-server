// Engine checks from the Hermes 1.0 notes (queue item 82, RokctAI/agent .rokct/sessions/transcripts/hermes-agent-1-0-notes.md
// ideas 4, 5 and 8). Each was found already fine in the engine; these tests keep it that way across a repin.
import { describe, expect, it } from "vitest";
import { STICKS_PLUGIN_TOOL_NAMES } from "../../../packages/contracts/src/bots/sticks-plugin-tools.generated.ts";
import { builtinAgentTools } from "../../../packages/adapters/src/tools/builtin.tool-definition.ts";
import { sticksPluginTools } from "../../../packages/adapters/src/tools/builtin-sticks-plugins.tool-definition.ts";
import { sticksTools } from "../../../packages/adapters/src/tools/builtin-sticks.tool-definition.ts";
import { isDeferredTool, partitionTools } from "../../../packages/adapters/src/tools/builtin-tool-bridge.ts";
import { HELPER_RUN_LIMITS } from "../../../packages/adapters/src/tasks/background-helpers.ts";
import { WRAP_UP_PROMPT, WRAP_UP_SKIPPED_TOOL_RESULT } from "../../../packages/adapters/src/runs/assembly/continuation.prompt.ts";
import { WRAP_UP_STOPPED_NOTE } from "../../../packages/adapters/src/runtime/pi/tools/pi-runtime-tools.ts";
import { JOB_CALLS } from "./tool-facts.js";

const schemaChars = (tools: readonly { name: string; description: string; inputSchema: unknown }[]) =>
  tools.reduce((n, t) => n + t.name.length + t.description.length + JSON.stringify(t.inputSchema).length, 0);

// Listed on purpose: small and used all the time, or (patch 0156) offered to a chief of staff only, who must know its tool unasked; send_paper (patch 0158) also says that a quote is never typed out; find_places (patch 0159) stands beside web_search, and only where the server has a key for it.
const LISTED = ["calculate", "check_credits", "show_steps", "ask_chief", "answer_senior_chief", "answer_chief", "send_paper", "find_places", "business_figures"];

describe("Hermes idea 4: plugin tools load only when a Stick needs them", () => {
  it("every plugins repo tool is deferred behind find_tool, like the heavy built-ins (patch 0040 makes them built-ins)", () => {
    for (const name of STICKS_PLUGIN_TOOL_NAMES) expect(isDeferredTool(name), name).toBe(true);
  });

  it("Pulsar and other Sticks tools are deferred too, except the few that are listed on purpose", () => {
    const listed = sticksTools.filter((t) => !isDeferredTool(t.name)).map((t) => t.name);
    expect(listed.filter((n) => !LISTED.includes(n))).toEqual([]);
  });

  it("a run offered every tool lists no plugin or Pulsar schema to the model on each step", () => {
    const { listed, deferred } = partitionTools(builtinAgentTools);
    const listedNames = new Set(listed.map((t) => t.name));
    for (const t of [...sticksPluginTools, ...sticksTools]) {
      if (LISTED.includes(t.name)) continue;
      expect(listedNames.has(t.name), t.name).toBe(false);
    }
    expect(listedNames.has("find_tool")).toBe(true);
    // What stays off every model step: the plugin and Pulsar schemas (about 4 characters a token).
    const kept = schemaChars(deferred.filter((t) => [...sticksPluginTools, ...sticksTools].some((s) => s.name === t.name)));
    expect(kept).toBeGreaterThan(10_000);
  });
});

describe("Hermes idea 5: a long helper job ends with a note, never a silent stop", () => {
  it("a helper may make as many tool calls as one job batch (60), not more", () => {
    expect(HELPER_RUN_LIMITS.wrapUpAfterToolCalls).toBe(JOB_CALLS);
  });

  it("at the limit the helper is told to stop and say what it did and what is unfinished", () => {
    expect(WRAP_UP_PROMPT).toMatch(/what is still unfinished/);
    expect(WRAP_UP_SKIPPED_TOOL_RESULT).toMatch(/Reply with your result/);
  });

  it("a helper that keeps calling tools after that ends with a stop note", () => {
    expect(WRAP_UP_STOPPED_NOTE).toBe("I stopped here because this task used all its tool calls.");
  });
});
