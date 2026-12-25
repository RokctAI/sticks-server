import { describe, expect, it } from "vitest";
import { STICKS_TOOL_NAMES } from "../../../packages/contracts/src/bots/builtin-tools.ts";
import { sticksTools as definitions, STICKS_PULSAR_AREAS } from "../../../packages/adapters/src/tools/builtin-sticks.tool-definition.ts";
import { sticksPluginTools } from "../../../packages/adapters/src/tools/builtin-sticks-plugins.tool-definition.ts";
import { builtinAgentTools } from "../../../packages/adapters/src/tools/builtin.tool-definition.ts";
import { isDeferredTool } from "../../../packages/adapters/src/tools/builtin-tool-bridge.ts";
import { outsideRunToolRequiresApproval, toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import { calculate } from "./calculator.js";
import {
  ALL_STICK_TOOL_NAMES,
  approvedPlugins,
  findOperation,
  hiddenStickTools,
  PULSAR_TOOL_AREAS,
  pluginOn,
  STICK_TOOLS,
  StickToolError,
  stickToolRequest,
} from "./stick-tools.js";

const ids = { stickId: "stick_1", threadId: "thread_1" };
const none = new Set<string>();

function documentProperties(doc: unknown, operationId: string): string[] {
  const paths = (doc as { paths: Record<string, Record<string, any>> }).paths;
  for (const item of Object.values(paths)) {
    for (const op of Object.values(item)) {
      if (op?.operationId !== operationId) continue;
      const body = op.requestBody?.content?.["application/json"]?.schema?.properties ?? {};
      const params = (op.parameters ?? []).map((p: { name: string }) => p.name);
      return [...Object.keys(body), ...params].filter((k) => !["stick_id", "thread_id", "stick", "thread"].includes(k)).sort();
    }
  }
  throw new Error(`no ${operationId}`);
}

describe("Stick tools: the built-in plugins reach Stick runs", () => {
  it("the patch's built-ins, the contract's names and the engine's tools are the same set", () => {
    expect([...definitions, ...sticksPluginTools].map((d) => d.name).sort()).toEqual([...ALL_STICK_TOOL_NAMES].sort());
    expect([...STICKS_TOOL_NAMES].sort()).toEqual([...ALL_STICK_TOOL_NAMES].sort());
    for (const name of ALL_STICK_TOOL_NAMES) expect(builtinAgentTools.some((t) => t.name === name)).toBe(true);
    expect([...STICKS_PULSAR_AREAS].sort()).toEqual([...PULSAR_TOOL_AREAS].sort());
  });

  it("plugins repo tools go to the plugin route with no approval row, ids stripped; writes ask the owner", () => {
    const r = stickToolRequest("slack_post_message", { channel: "C1", text: "hi", stick_id: "evil" }, ids, none);
    expect(r).toEqual({ plugin: "plugins", method: "POST", path: "/internal/plugin-tools/slack_post_message", body: { channel: "C1", text: "hi" } });
    expect(toolRequiresApproval("slack_post_message", false)).toBe(true);
    expect(toolRequiresApproval("slack_list_channels", false, true)).toBe(false);
    expect(hiddenStickTools(none)).not.toContain("slack_list_channels");
  });

  it("every tool is an operation of its plugin's document, with the same parameters (ids excepted)", () => {
    for (const [name, entry] of STICK_TOOLS) {
      const doc = entry.document("https://engine.local");
      expect(findOperation(doc, entry.operationId), name).toBeDefined();
      const def = definitions.find((d) => d.name === name)!;
      const props = Object.keys((def.inputSchema as { properties: object }).properties).sort();
      const fromDoc = documentProperties(doc, entry.operationId);
      // record-confirm's document gives no property list; its body is checked by the route.
      if (fromDoc.length) expect(props, name).toEqual(fromDoc);
    }
  });

  it("the calculator truly reaches a Stick run: always listed, free, not tainting, always on", () => {
    expect(isDeferredTool("calculate")).toBe(false);
    expect(toolRequiresApproval("calculate", false)).toBe(false);
    expect(outsideRunToolRequiresApproval("webhook", "calculate")).toBe(false);
    expect(toolResultTaintsRun("calculate")).toBe(false);
    expect(hiddenStickTools(none)).not.toContain("calculate");
    const r = stickToolRequest("calculate", { expression: "(1200 + 350.50) * 15%", places: 2 }, ids, none);
    expect(r).toMatchObject({ method: "POST", path: "/internal/calc" });
    expect(r.body).toMatchObject({ stick_id: "stick_1", thread_id: "thread_1" });
    expect(calculate(r.body!.expression, r.body!.places, {}).result).toBe("232.58");
  });

  it("the credits look-up reaches every Stick run: always listed, no approval, reads only", () => {
    expect(isDeferredTool("check_credits")).toBe(false);
    expect(toolRequiresApproval("check_credits", false)).toBe(false);
    expect(outsideRunToolRequiresApproval("webhook", "check_credits")).toBe(false);
    expect(toolResultTaintsRun("check_credits")).toBe(false);
    expect(hiddenStickTools(none)).not.toContain("check_credits");
    const r = stickToolRequest("check_credits", { steps: 80, stick: "other" }, ids, none);
    expect(r).toEqual({ plugin: "credits-look", method: "GET", path: "/internal/credits/look?steps=80&stick=stick_1&thread=thread_1" });
  });

  it("stick and chat come from the run; ids the model sends are replaced", () => {
    const r = stickToolRequest("set_goal", { goal: "Send the quote", thread_id: "someone_else", stick_id: "other" }, ids, none);
    expect(r).toEqual({ plugin: "goal", method: "POST", path: "/internal/goal", body: { goal: "Send the quote", stick_id: "stick_1", thread_id: "thread_1" } });
    const g = stickToolRequest("get_record_answer", { requestId: "req_9", stick: "other" }, ids, none);
    expect(g.method).toBe("GET");
    expect(g.path).toBe("/internal/record-requests/req_9?stick=stick_1&thread=thread_1");
  });

  it("a path parameter must look like an id", () => {
    expect(() => stickToolRequest("get_record_answer", { requestId: "../calc" }, ids, none)).toThrow(StickToolError);
  });

  it("admin plugins stay off until approved in plugin_draft, and their tools are hidden", () => {
    expect(() => stickToolRequest("email_send", { to: "a@b.c", subject: "s", body: "b" }, ids, none)).toThrow(/not switched on/);
    expect(hiddenStickTools(none)).toEqual(expect.arrayContaining(["email_send", "tenders_prefs", "documents_parse"]));
    // pulsar_find stays: every Stick reads the Plan On A Page (plan-editor.ts).
    expect(hiddenStickTools(none)).not.toContain("pulsar_find");
    const on = new Set(["email", "tenders"]);
    expect(hiddenStickTools(on)).not.toContain("email_send");
    expect(stickToolRequest("tenders_equity", { purpose: "A van", amount: 1, field: "services", from_tenders: 0, from_grants: 0, from_loan: 0 }, ids, on)).toMatchObject({ method: "POST", path: expect.stringContaining("/internal/tenders/equity") });
    expect(stickToolRequest("tenders_prefs", { kind: "grant" }, ids, on).path).toBe("/internal/tenders/prefs?kind=grant&stick=stick_1&thread=thread_1");
  });

  it("Pulsar tools pick the area's plugin, which is on by default", () => {
    expect(() => stickToolRequest("pulsar_find", { area: "crm", doctype: "Lead" }, ids, none)).not.toThrow();
    const on = new Set(["pulsar-crm"]);
    expect(hiddenStickTools(on)).not.toContain("pulsar_find");
    const r = stickToolRequest("pulsar_create", { area: "crm", doctype: "Lead", fields: { lead_name: "Thabo" } }, ids, on);
    expect(r).toMatchObject({ plugin: "pulsar-crm", method: "POST", path: "/internal/pulsar/crm/create", body: { doctype: "Lead", fields: { lead_name: "Thabo" } } });
    expect(() => stickToolRequest("pulsar_find", { area: "nowhere", doctype: "Lead" }, ids, on)).toThrow(/area must be/);
  });

  it("writes outside the Stick's own state ask the owner; its own state runs free", () => {
    for (const name of ["email_send", "email_move", "email_unsubscribe", "tenders_submit", "pulsar_create", "pulsar_update", "pulsar_submit"]) {
      expect(toolRequiresApproval(name, false), name).toBe(true);
    }
    for (const name of ["set_goal", "complete_goal", "set_duty", "ask_to_confirm_record", "email_search", "pulsar_find"]) {
      expect(toolRequiresApproval(name, false), name).toBe(false);
    }
    // Mail and records are other people's text.
    expect(toolResultTaintsRun("email_read")).toBe(true);
    expect(toolResultTaintsRun("pulsar_get")).toBe(true);
  });

  it("never hides the onboarding (0025) or lesson host (0026) tools: it only names Sticks plugin tools", () => {
    for (const approved of [none, new Set(["email", "tenders", "pulsar-crm"])]) {
      const hidden = hiddenStickTools(approved);
      for (const name of hidden) expect(STICKS_TOOL_NAMES as readonly string[]).toContain(name);
      for (const name of ["onboarding_state", "onboarding_save_answer", "onboarding_finish", "lesson_script_so_far"]) expect(hidden).not.toContain(name);
    }
  });

  it("reads approved plugins from plugin_draft; a missing table means none", async () => {
    expect(await approvedPlugins(async () => [{ name: "email" }])).toEqual(new Set(["email"]));
    expect(await approvedPlugins(async () => { throw new Error("relation does not exist"); })).toEqual(new Set());
  });
});

describe("Pulsar SDK plugins are on by default", () => {
  it("treats pulsar-crm and pulsar-accounts as on with no approval", () => {
    expect(pluginOn("pulsar-crm", new Set())).toBe(true);
    expect(pluginOn("pulsar-accounts", new Set())).toBe(true);
    expect(pluginOn("github", new Set())).toBe(false);
  });
});
