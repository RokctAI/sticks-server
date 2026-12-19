import { afterEach, describe, expect, it } from "vitest";
import { sticksTurnSteer, sticksTurnSteers } from "../../../packages/adapters/src/runtime/pi/tools/turn-budget.ts";
import {
  CHECK_BEFORE_DONE_NOTE,
  CheckedBeforeDone,
  callKind,
  checkBeforeDoneOn,
  nameWords,
  realCall,
  shellKind,
  type SteerCall,
} from "./checked-before-done.js";
import type { HarnessEvent } from "./harness.js";

const c = (name: string, args: Record<string, unknown> = {}, failed = false): SteerCall => ({ name, args, failed });
const shell = (command: string, failed = false) => c("shell", { command }, failed);
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("what a call did", () => {
  it("splits tool names into words and drops an MCP prefix", () => {
    expect(nameWords("xero_create_invoice")).toEqual(["xero", "create", "invoice"]);
    expect(nameWords("mcp__google_drive__updateFile")).toEqual(["update", "file"]);
    expect(nameWords("ticket-get")).toEqual(["ticket", "get"]);
  });

  it("unwraps use_tool and the connector runners to the real tool", () => {
    expect(realCall(c("use_tool", { name: "xero_create_invoice", arguments: { a: 1 } }))).toEqual({ name: "xero_create_invoice", args: { a: 1 } });
    expect(realCall(c("use_tool", {}))).toEqual({ name: "use_tool", args: {} });
    expect(callKind(c("use_tool", { name: "ticket_update", arguments: {} }))).toBe("change");
    expect(callKind(c("connectors_execute_tool", { tool: "xero_list_invoices", args: {} }))).toBe("check");
  });

  it("tells changes from checks by the tool's name", () => {
    for (const name of ["write_file", "xero_create_invoice", "ticket_update", "delete_item", "browser_act", "computer_act", "save_page", "schedule_create", "create_event", "stripe_create_refund", "save_draft"])
      expect(callKind(c(name)), name).toBe("change");
    for (const name of ["read_file", "list_files", "web_fetch", "browser_snapshot", "computer_observe", "ticket_get", "xero_get_invoice", "read_email", "schedule_list", "screenshot", "read_page", "web_search"])
      expect(callKind(c(name)), name).toBe("check");
  });

  it("counts talking, memory, finding tools and sends as neither", () => {
    for (const name of ["message_user", "ask_user", "remember", "save_memory", "find_tool", "skill_read", "scratchpad_add", "ask_bot", "handoff_to_bot", "send_email", "gmail_send", "whatsapp_send_text", "ticket_comment", "some_provider_tool"])
      expect(callKind(c(name)), name).toBe("neither");
  });

  it("reads a shell command for what it does", () => {
    expect(shellKind("pnpm test")).toBe("check");
    expect(shellKind("pytest -q tests/")).toBe("check");
    expect(shellKind("cat out.json | jq .total")).toBe("check");
    expect(shellKind("git diff --stat")).toBe("check");
    expect(shellKind("echo hi > notes.txt")).toBe("change");
    expect(shellKind("sed -i 's/a/b/' x.py")).toBe("change");
    expect(shellKind("git commit -am fix")).toBe("change");
    expect(shellKind("npm install left-pad")).toBe("change");
    expect(shellKind("rm -rf build")).toBe("change");
    expect(shellKind("python3 fix.py > out.txt && pytest")).toBe("both");
    expect(shellKind("node -e 'const f = (x) => x'")).toBe("neither");
    expect(shellKind("python3 make_report.py 2>/dev/null")).toBe("neither");
    expect(shellKind("make report >/dev/null")).toBe("neither");
    expect(callKind(c("shell", {}))).toBe("neither");
    expect(callKind(shell("ls -la"))).toBe("check");
  });
});

describe("a run that changes something", () => {
  afterEach(() => sticksTurnSteers.splice(0));

  it("is told once to check its result when a change is left unchecked after its tools", () => {
    const t = new CheckedBeforeDone();
    expect(t.steer({ runId: "r1", calls: [c("read_file")] })).toBeUndefined();
    expect(t.steer({ runId: "r1", calls: [c("write_file")] })).toBe(CHECK_BEFORE_DONE_NOTE);
    expect(t.unchecked("r1")).toEqual(["write_file"]);
    // Once per run, even with more changes after.
    expect(t.steer({ runId: "r1", calls: [c("ticket_update")] })).toBeUndefined();
    expect(t.unchecked("r1")).toEqual(["write_file", "ticket_update"]);
  });

  it("is not told when it checked the change in the same batch or before its next model call", () => {
    const t = new CheckedBeforeDone();
    expect(t.steer({ runId: "r1", calls: [c("write_file"), c("read_file")] })).toBeUndefined();
    expect(t.unchecked("r1")).toEqual([]);
    expect(t.steer({ runId: "r2", calls: [shell("sed -i 's/a/b/' x.py && pnpm test")] })).toBeUndefined();
  });

  it("counts a check only once it follows the change", () => {
    const t = new CheckedBeforeDone();
    expect(t.steer({ runId: "r1", calls: [c("read_file"), c("write_file")] })).toBe(CHECK_BEFORE_DONE_NOTE);
  });

  it("does not count a failed change, nor a failed check", () => {
    const t = new CheckedBeforeDone();
    expect(t.steer({ runId: "r1", calls: [c("write_file", {}, true)] })).toBeUndefined();
    expect(t.unchecked("r1")).toEqual([]);
    expect(t.steer({ runId: "r2", calls: [c("write_file"), c("read_file", {}, true)] })).toBe(CHECK_BEFORE_DONE_NOTE);
  });

  it("leaves a run alone that only reads, talks or sends", () => {
    const t = new CheckedBeforeDone();
    expect(t.steer({ runId: "r1", calls: [c("web_search"), c("send_email"), c("message_user"), c("remember")] })).toBeUndefined();
    expect(t.steer({ runId: "r1", calls: [] })).toBeUndefined();
    expect(t.steer({ runId: "", calls: [c("write_file")] })).toBeUndefined();
  });

  it("keeps each run apart", () => {
    const t = new CheckedBeforeDone();
    expect(t.steer({ runId: "r1", calls: [c("write_file")] })).toBe(CHECK_BEFORE_DONE_NOTE);
    expect(t.steer({ runId: "r2", calls: [c("write_file")] })).toBe(CHECK_BEFORE_DONE_NOTE);
  });

  it("writes unchecked_end when the run ends with a change no check followed, and forgets the run", async () => {
    const events: HarnessEvent[] = [];
    const t = new CheckedBeforeDone((e) => events.push(e));
    t.steer({ runId: "r1", calls: [c("use_tool", { name: "xero_create_invoice", arguments: {} })] });
    t.finished({ runId: "r1", botId: "b1", threadId: "t1", outcome: "completed" });
    await settle();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "unchecked_end", stick: "b1", thread: "t1", run: "r1", tool: "xero_create_invoice", detail: { noted: true } });
    expect(t.unchecked("r1")).toEqual([]);
    t.steer({ runId: "r2", calls: [c("write_file"), c("read_file")] });
    t.finished({ runId: "r2", botId: "b1", threadId: "t1", outcome: "completed" });
    t.finished({ runId: "never-seen" });
    await settle();
    expect(events).toHaveLength(1);
  });

  it("never lets a failing recorder break the run's finish", async () => {
    const t = new CheckedBeforeDone(() => Promise.reject(new Error("db down")));
    t.steer({ runId: "r1", calls: [c("write_file")] });
    expect(() => t.finished({ runId: "r1" })).not.toThrow();
    await settle();
  });

  it("gets the batch through the engine's turn steers, beside another note (patch 0082)", () => {
    const t = new CheckedBeforeDone();
    sticksTurnSteers.push(({ runId }) => (runId === "r1" ? "wrap up" : undefined));
    sticksTurnSteers.push(t.steer);
    expect(sticksTurnSteer("r1", [c("write_file")])).toBe(`wrap up\n\n${CHECK_BEFORE_DONE_NOTE}`);
    expect(sticksTurnSteer("r2", [c("write_file")])).toBe(CHECK_BEFORE_DONE_NOTE);
    expect(sticksTurnSteer("r3")).toBeUndefined();
  });

  it("is on unless STICKS_CHECK_BEFORE_DONE is off", () => {
    expect(checkBeforeDoneOn({})).toBe(true);
    expect(checkBeforeDoneOn({ STICKS_CHECK_BEFORE_DONE: " OFF " })).toBe(false);
    expect(checkBeforeDoneOn({ STICKS_CHECK_BEFORE_DONE: "on" })).toBe(true);
  });
});
