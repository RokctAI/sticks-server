import { describe, expect, it } from "vitest";
import { BUILTIN_TOOL_NAMES } from "../../../packages/contracts/src/bots/builtin-tools.ts";
import { STICKS_PLUGIN_WRITE_TOOLS } from "../../../packages/contracts/src/bots/sticks-plugin-tools.generated.ts";
import { toolRequiresApproval } from "../../../packages/core/src/runs/action-approval.ts";
import { askedQuantity, estimate, factsFor, JOB_CALLS, jobApproval, TOOL_FACTS } from "./tool-facts.js";

// Steps that ask first and get no second look, because nothing reaches anybody outside: they stay with the person, their own
// devices or the Stick, or the engine has a look of its own.
const STAYS = [
  // the person's own calendar, notes and drafts on their own device, and what they see on it
  "create_calendar_event", "create_reminder", "complete_reminder", "create_note", "draft_mac_mail", "user_computer_shell", "user_computer_observe", "user_computer_act",
  // the business's own Sticks, rules, memory and secrets
  "archive_bot", "set_child_bot_model", "set_child_instructions", "create_space", "suggest_approval_rule", "respond_agent_connection", "remove_mcp_server", "claim_email_address",
  "secret_request", "forget_secret", "forget_memory", "delete_shared_memory", "skill_delete", "set_vat_number", "business_plan_save",
  // paid from credits or a wallet with a limit of its own; helpers that code
  "generate_image", "generate_video", "service_call", "cloud_agent_launch", "cloud_agent_reply", "cloud_agent_cancel", "feedback",
];

describe("tool facts", () => {
  it("finds the count the person asks for, not years, money or percentages", () => {
    expect(askedQuantity("get me 2000 businesses around my area")).toBe(2000);
    expect(askedQuantity("find 5k leads in Cape Town")).toBe(5000);
    expect(askedQuantity("list 2,500 suppliers")).toBe(2500);
    expect(askedQuantity("sales in 2026 above R5000, up 20%")).toBeUndefined();
    expect(askedQuantity("add a note: call supplier Monday")).toBeUndefined();
  });

  it("does the maths from the tool's yield: 2000 at 20 per call is a big job", () => {
    const e = estimate("get me 2000 businesses around me", "pulsar_find", {});
    expect(e?.calls).toBe(100);
    expect(e?.big).toBe(true);
    expect(estimate("get me 2000 businesses", "pulsar_find", { limit: 100 })?.calls).toBe(20);
    expect(estimate("show me 40 customers", "pulsar_find", {})?.big).toBe(false);
    expect(estimate("send 2000 emails", "email_send", {})).toBeUndefined(); // irreversible: confirm rules, not this
    expect(factsFor("pulsar_submit").irreversible).toBe(true);
    expect(JOB_CALLS).toBe(60);
  });

  it("asks the owner in an owner-run company, and the running Stick inside its buy limit in Operator mode", () => {
    const e = estimate("get me 2000 businesses", "pulsar_find", {}, 1)!;
    const owner = jobApproval(e, { operator: false, allowedCard: false });
    expect(owner.ok).toBe(false);
    expect(owner.ok ? "" : owner.ask).toBe("owner");
    expect(jobApproval(e, { operator: false, allowedCard: true }).ok).toBe(true);
    const inside = jobApproval(e, { operator: true, buyLimit: 500, allowedCard: false });
    expect(inside.ok && inside.by).toBe("operator");
    const above = jobApproval(e, { operator: true, buyLimit: 50, allowedCard: false });
    expect(above.ok ? "" : above.ask).toBe("shareholders");
  });
});

describe("no step that sends is left out of the second look (agent queue item 1155)", () => {
  it("every tool of a connected app that writes says whether it can be taken back; a new one fails here until it does", () => {
    expect(STICKS_PLUGIN_WRITE_TOOLS.filter((t) => !Object.hasOwn(TOOL_FACTS, t))).toEqual([]);
  });

  it("so does every other step that asks first", () => {
    const asks = BUILTIN_TOOL_NAMES.filter((t) => toolRequiresApproval(t, false));
    expect(asks.filter((t) => !Object.hasOwn(TOOL_FACTS, t) && !STAYS.includes(t))).toEqual([]);
    expect(STAYS.filter((t) => Object.hasOwn(TOOL_FACTS, t))).toEqual([]);
  });

  it("a name that sends, forwards, replies or posts is never down as one that can be taken back", () => {
    const back = Object.entries(TOOL_FACTS).filter(([, f]) => !f.readOnly && !f.irreversible).map(([t]) => t);
    expect(back.filter((t) => /(^|_)(send|forward|reply|post|share|pay|delete|merge)(_|$)/.test(t))).toEqual([]);
  });
});
