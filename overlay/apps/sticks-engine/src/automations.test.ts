import { describe, expect, it } from "vitest";
import { buildApprovalAskBlock } from "../../../packages/adapters/src/approvals/approval-ask.ts";
import { planActionGate, toolAllowsStandingApproval, toolAsksInEveryMode, toolRequiresApproval } from "../../../packages/core/src/runs/action-approval.ts";
import { AUTOMATIONS_PATH, AUTOMATIONS_PLUGIN, automationsCall, NO_OWNER_WORD, NOT_CHIEF_OF_STAFF } from "./automations.js";
import type { VatDeps } from "./company-vat.js";
import { CHIEF_OF_STAFF_INSTRUCTIONS } from "./onboarding-sessions.js";
import { hiddenStickTools, pluginOn, stickToolRequest } from "./stick-tools.js";

const OWNER = "owner@acme.co";
const WORDS = { key: "booking-made", subject: "Your booking on {day}", message: "Hi {name},\n\nSee you at {time}." };
const PAGE = {
  automations: [{ key: "booking-made", title: "Booking made", on: true, approved: true, approved_by: OWNER, usual_message: "x", subject: "S", message: "M", days: null }],
  may_change: true,
  sender: "Acme",
  answers_to: "hello@acme.co",
};
type Sent = { stick: string; who: string; cmd: string; payload: Record<string, unknown> };

function deps(answer: unknown, chief = true): VatDeps & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    isChief: async () => chief,
    gateway: async (stick, who) => async (cmd, payload) => {
      sent.push({ stick, who, cmd, payload });
      return answer;
    },
  };
}

describe("the chief of staff switches messages to customers on for the owner (queue item 468)", () => {
  it("are tools every run has, always on, with the Stick taken from the run", () => {
    expect(pluginOn(AUTOMATIONS_PLUGIN, new Set())).toBe(true);
    for (const tool of ["list_automations", "switch_on_automation", "switch_off_automation", "leave_out_of_automations"]) expect(hiddenStickTools(new Set())).not.toContain(tool);
    const r = stickToolRequest("switch_on_automation", { ...WORDS, stick_id: "other" }, { stickId: "cos", threadId: "t1" }, new Set());
    expect(r).toEqual({ plugin: AUTOMATIONS_PLUGIN, method: "POST", path: `${AUTOMATIONS_PATH}/switch-on`, body: { ...WORDS, stick_id: "cos", thread_id: "t1" } });
  });

  it("asks the owner in every approval mode, whatever rule or reviewer there is; looking and switching off don't", () => {
    expect(toolRequiresApproval("switch_on_automation", false)).toBe(true);
    expect(toolAllowsStandingApproval("switch_on_automation")).toBe(false);
    for (const mode of ["ask", "auto", "never"] as const) {
      const plan = planActionGate({
        resolved: { decision: "allow", source: "always_allow", matchingRules: [] } as never,
        mode,
        mandatory: true,
        everyMode: toolAsksInEveryMode("switch_on_automation"),
        consequential: true,
        checkerConfigured: true,
      });
      expect(plan).toBe("ask");
    }
    expect(toolRequiresApproval("list_automations", false)).toBe(false);
    expect(toolRequiresApproval("switch_off_automation", false)).toBe(false);
  });

  it("shows the owner the whole message on the card, and offers no standing yes", () => {
    const message = `Hi {name},\n\n${"word ".repeat(390)}the end`;
    const card = buildApprovalAskBlock("e1", "switch_on_automation", { ...WORDS, message, days: 3 }, []) as unknown as { text: string; detail: string; actions: { id: string }[] };
    expect(card.text).toBe("Send this to customers from now on? (booking made)");
    expect(card.detail).toBe(`Subject: ${WORDS.subject}\n\n${message}\n\nDays: 3`);
    expect(card.actions.map((a) => a.id)).toEqual(["allow", "deny"]);
  });

  it("sends the approved words to the business's site with the person who asked", async () => {
    const d = deps(PAGE);
    const r = await automationsCall(d, "switch-on", "cos", OWNER, { ...WORDS, days: 2, thread_id: "t1" });
    expect(d.sent).toEqual([{ stick: "cos", who: OWNER, cmd: "api.automations.switch_on", payload: { ...WORDS, days: 2 } }]);
    expect(r).toEqual({
      status: 200,
      body: { automations: [{ key: "booking-made", title: "Booking made", on: true, approved: true, subject: "S", message: "M" }], sent_as: "Acme", answers_go_to: "hello@acme.co" },
    });
  });

  it("lists and switches off", async () => {
    const d = deps(PAGE);
    expect((await automationsCall(d, "list", "cos", OWNER, { stick_id: "cos" })).status).toBe(200);
    expect((await automationsCall(d, "switch-off", "cos", OWNER, { key: "booking-made" })).status).toBe(200);
    expect(d.sent.map((s) => [s.cmd, s.payload])).toEqual([
      ["api.automations.list", {}],
      ["api.automations.switch_off", { key: "booking-made" }],
    ]);
  });

  it("leaves one disputed invoice out, and lets it in again, on the owner's word", async () => {
    const about = { doctype: "Sales Invoice", name: "SINV-1" };
    const d = deps({ ...about, left_out: true });
    expect(await automationsCall(d, "leave-out", "cos", OWNER, about)).toEqual({ status: 200, body: { ...about, left_out: true } });
    await automationsCall(d, "leave-out", "cos", OWNER, { ...about, on: false });
    expect(d.sent.map((s) => [s.cmd, s.payload.on])).toEqual([["api.automations.leave_out", 1], ["api.automations.leave_out", 0]]);
    expect((await automationsCall(d, "leave-out", "cos", OWNER, { doctype: "Sales Invoice" })).status).toBe(400);
    expect((await automationsCall(d, "leave-out", "cos", undefined, about)).status).toBe(403);
    expect((await automationsCall(deps({}, false), "leave-out", "clerk", OWNER, about)).status).toBe(403);
    expect(toolRequiresApproval("leave_out_of_automations", false)).toBe(false);
  });

  it("refuses a call without the words, any other Stick, and a call nobody asked for, before Pulsar is asked", async () => {
    const d = deps(PAGE);
    expect((await automationsCall(d, "switch-on", "cos", OWNER, { key: "booking-made" })).status).toBe(400);
    expect((await automationsCall(d, "switch-on", "cos", OWNER, { ...WORDS, message: "  " })).status).toBe(400);
    expect((await automationsCall(d, "switch-off", "cos", OWNER, {})).status).toBe(400);
    expect(await automationsCall(d, "switch-on", "cos", undefined, WORDS)).toEqual({ status: 403, body: { error: NO_OWNER_WORD } });
    const other = deps(PAGE, false);
    expect(await automationsCall(other, "list", "clerk", OWNER, {})).toEqual({ status: 403, body: { error: NOT_CHIEF_OF_STAFF } });
    expect([...d.sent, ...other.sent]).toEqual([]);
  });

  it("passes on what the site refuses", async () => {
    const r = await automationsCall(deps({ status: "error", message: "Only the owner can change the automations. Nothing was changed." }), "switch-on", "cos", "clerk@acme.co", WORDS);
    expect(r).toEqual({ status: 400, body: { error: "Only the owner can change the automations. Nothing was changed." } });
    const none: VatDeps = { isChief: async () => true, gateway: async () => undefined };
    expect((await automationsCall(none, "list", "cos", OWNER, {})).status).toBe(503);
  });

  it("tells the chief of staff how", () => {
    expect(CHIEF_OF_STAFF_INSTRUCTIONS).toContain("switch_on_automation");
    expect(CHIEF_OF_STAFF_INSTRUCTIONS).toContain("All are off until the owner switches them on");
  });
});
