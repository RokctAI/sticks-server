import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { STICKS_TOOL_NAMES } from "../../../packages/contracts/src/bots/builtin-tools.ts";
import { sticksTools as definitions, STICKS_PULSAR_AREAS } from "../../../packages/adapters/src/tools/builtin-sticks.tool-definition.ts";
import { sticksPluginTools } from "../../../packages/adapters/src/tools/builtin-sticks-plugins.tool-definition.ts";
import { builtinAgentTools } from "../../../packages/adapters/src/tools/builtin.tool-definition.ts";
import { isDeferredTool } from "../../../packages/adapters/src/tools/builtin-tool-bridge.ts";
import { outsideRunToolRequiresApproval, toolAllowsStandingApproval, toolAsksInEveryMode, toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import { calculate } from "./calculator.js";
import { PICTURE_READING_TOOLS } from "../../../packages/adapters/src/media/tool-result-image.ts";
import { PAGE_READING_TOOLS } from "../../../packages/adapters/src/runs/tools/run-tools-file-pictures.ts";
import { FACT_FIELDS } from "./tender-forms.js";
import { CHECK_KINDS, MOST_ITEMS } from "./tender-pack.js";
import { MAX_PLAN_TASKS } from "./tenders-plugin.js";
import {
  ALL_STICK_TOOL_NAMES,
  approvedPlugins,
  findOperation,
  hiddenStickTools,
  PLAN_PLUGINS,
  PULSAR_TOOL_AREAS,
  pluginOn,
  STICK_TOOLS,
  StickToolError,
  stickToolRequest,
  toolsOf,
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

  it("no operation of a plugin is left out: a Stick has a tool for each (tenders_plan had none, agent queue item 963)", () => {
    for (const [name, entry] of STICK_TOOLS) {
      const paths = (entry.document("https://engine.local") as { paths: Record<string, Record<string, { operationId?: string }>> }).paths;
      for (const op of Object.values(paths).flatMap((item) => Object.values(item))) expect(STICK_TOOLS.has(op.operationId!), `${entry.plugin} (${name}): ${op.operationId}`).toBe(true);
    }
  });

  it("every tool that our words tell a Stick to use is one that a Stick can call", () => {
    const can = new Set<string>(builtinAgentTools.map((t) => t.name));
    // Named the same way in our words, but no tools: a function of the calculator, and fields of a call.
    const notTools = new Set(["add_working_days", "which_one", "read_id", "make_form", "week_of", "get_branch", "weekend_brief", "weather_town"]);
    const here = dirname(fileURLToPath(import.meta.url));
    const files = readdirSync(here).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    const missing: string[] = [];
    let seen = 0;
    for (const file of files) {
      const said = readFileSync(join(here, file), "utf8").split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
      for (const [, name] of said.matchAll(/\b(?:[Cc]all|calls|calling|called|[Uu]se|using|with)\s+`?([a-z]+(?:_[a-z0-9]+)+)\b/g)) {
        if (can.has(name!)) seen++;
        else if (!notTools.has(name!)) missing.push(`${file}: ${name}`);
      }
    }
    expect(missing).toEqual([]);
    expect(seen).toBeGreaterThan(20); // it does find them
  });

  it("work for Claude Code asks no approval of its own: connecting it was the yes, and it only drafts (claude-team.ts)", () => {
    expect(toolRequiresApproval("claude_code_job", false)).toBe(false);
    expect(toolResultTaintsRun("claude_code_job")).toBe(false);
  });

  it("another mailbox sends, unsubscribes and moves only with a person's yes, whatever the approval mode; reading asks nothing", () => {
    for (const name of ["email_send", "email_unsubscribe", "email_move"]) {
      expect(toolAsksInEveryMode(name), name).toBe(true);
      expect(toolAllowsStandingApproval(name), name).toBe(false);
    }
    for (const name of [...toolsOf("email"), ...toolsOf("pulsar-documents")]) {
      const entry = STICK_TOOLS.get(name)!;
      const writes = findOperation(entry.document("https://engine.local"), name)!.method === "POST";
      // documents_parse is a POST because it carries a file; it saves nothing.
      expect(toolRequiresApproval(name, false), name).toBe(writes && name !== "documents_parse");
      expect(toolResultTaintsRun(name), name).toBe(true);
    }
  });

  it("the tender plan runs without a card, and the final Submit asks the owner whatever the approval mode (Ray 2026-12-06)", () => {
    const tasks = [{ id: "a", subject: "Fill in the forms" }];
    expect(stickToolRequest("tenders_plan", { slug: "road", kind: "grant", tasks, stick_id: "other" }, ids, new Set(["tenders"]))).toEqual({
      plugin: "tenders", method: "POST", path: "/internal/tenders/plan", body: { slug: "road", kind: "grant", tasks, stick_id: "stick_1", thread_id: "thread_1" },
    });
    const def = definitions.find((d) => d.name === "tenders_plan")!.inputSchema as { properties: { tasks: { maxItems: number } } };
    expect(def.properties.tasks.maxItems).toBe(MAX_PLAN_TASKS);
    expect(toolRequiresApproval("tenders_plan", false)).toBe(false);
    expect(toolAsksInEveryMode("tenders_submit")).toBe(true);
    expect(toolAllowsStandingApproval("tenders_submit")).toBe(false);
  });

  it("a tender is read, listed and packed without a card, for nothing leaves the business; what its papers say taints the run", () => {
    const on = new Set(["tenders"]);
    expect(stickToolRequest("tenders_read", { slug: "road", file: "2", page: 4 }, ids, on)).toEqual({ plugin: "tenders", method: "GET", path: "/internal/tenders/read?slug=road&file=2&page=4&stick=stick_1&thread=thread_1" });
    for (const name of ["tenders_read", "tenders_checklist", "tenders_pack"]) expect(toolRequiresApproval(name, false), name).toBe(false);
    expect(toolResultTaintsRun("tenders_read")).toBe(true);
    expect(PICTURE_READING_TOOLS.has("tenders_read")).toBe(true);
    expect(PAGE_READING_TOOLS).toContain("tenders_read");
    const checklist = definitions.find((d) => d.name === "tenders_checklist")!.inputSchema as { properties: { items: { maxItems: number; items: { properties: { kind: { enum: string[] } } } } } };
    expect(checklist.properties.items.maxItems).toBe(MOST_ITEMS);
    expect(checklist.properties.items.items.properties.kind.enum).toEqual([...CHECK_KINDS]);
    // Only plain facts can be told for a form: never a price, a PIN or who signs.
    const pack = definitions.find((d) => d.name === "tenders_pack")!.inputSchema as { properties: { facts: { properties: object } } };
    expect(Object.keys(pack.properties.facts.properties).sort()).toEqual([...FACT_FIELDS].sort());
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

  it("a plugin that is not approved in plugin_draft stays off, and its tools are hidden", () => {
    expect(() => stickToolRequest("email_send", { to: "a@b.c", subject: "s", body: "b" }, ids, none)).toThrow(/not switched on/);
    expect(hiddenStickTools(none)).toEqual(expect.arrayContaining(["email_send", "tenders_prefs"]));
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
    // The document reader was never stored, so nobody could have approved it (agent queue item 1011).
    expect(pluginOn("pulsar-documents", new Set())).toBe(true);
    expect(hiddenStickTools(new Set())).not.toContain("documents_parse");
    expect(PLAN_PLUGINS.map((plugin) => toolsOf(plugin).length > 0)).toEqual(PLAN_PLUGINS.map(() => true));
    expect(pluginOn("github", new Set())).toBe(false);
  });
});
