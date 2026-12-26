import { describe, expect, it } from "vitest";
import { sticksTools } from "../../../packages/adapters/src/tools/builtin-sticks.tool-definition.ts";
import { toolAsksInEveryMode, toolRequiresApproval } from "../../../packages/core/src/runs/action-approval.ts";
import { AUTOMATIONS_PATH, AUTOMATIONS_PLUGIN, automationsCall, NO_OWNER_WORD, NOT_CHIEF_OF_STAFF, SWITCH_ON_IN_APP } from "./automations.js";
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

describe("the chief of staff looks after the messages to customers for the owner (queue items 468 and 759)", () => {
  it("are tools every run has, always on, with the Stick taken from the run", () => {
    expect(pluginOn(AUTOMATIONS_PLUGIN, new Set())).toBe(true);
    for (const tool of ["list_automations", "switch_on_automation", "switch_off_automation", "leave_out_of_automations"]) expect(hiddenStickTools(new Set())).not.toContain(tool);
    const r = stickToolRequest("switch_on_automation", { ...WORDS, stick_id: "other" }, { stickId: "cos", threadId: "t1" }, new Set());
    expect(r).toEqual({ plugin: AUTOMATIONS_PLUGIN, method: "POST", path: `${AUTOMATIONS_PATH}/switch-on`, body: { ...WORDS, stick_id: "cos", thread_id: "t1" } });
  });

  it("switches nothing on and raises no card: in the app a card shows its question, not the words under it", async () => {
    for (const tool of ["list_automations", "switch_on_automation", "switch_off_automation"]) expect(toolRequiresApproval(tool, false)).toBe(false);
    expect(toolAsksInEveryMode("switch_on_automation")).toBe(false);
    const d = deps(PAGE);
    // The same answer for a yes to a card from before this change, which still carries the words.
    for (const args of [{ key: "booking-made" }, { ...WORDS, days: 2, thread_id: "t1" }])
      expect(await automationsCall(d, "switch-on", "cos", OWNER, args)).toEqual({ status: 400, body: { error: SWITCH_ON_IN_APP } });
    expect(d.sent).toEqual([]);
    expect(SWITCH_ON_IN_APP).toContain("Profile, More, Automations");
    expect(SWITCH_ON_IN_APP).toMatch(/Nothing was changed\.$/);
    expect(sticksTools.find((t) => t.name === "switch_on_automation")?.description).toContain("It switches nothing on by itself");
  });

  it("shows the Stick what it needs of the page", async () => {
    expect(await automationsCall(deps(PAGE), "list", "cos", OWNER, {})).toEqual({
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

  it("refuses a call that names none, any other Stick, and a call nobody asked for, before Pulsar is asked", async () => {
    const d = deps(PAGE);
    expect((await automationsCall(d, "switch-off", "cos", OWNER, {})).status).toBe(400);
    expect(await automationsCall(d, "switch-off", "cos", undefined, WORDS)).toEqual({ status: 403, body: { error: NO_OWNER_WORD } });
    const other = deps(PAGE, false);
    expect(await automationsCall(other, "list", "clerk", OWNER, {})).toEqual({ status: 403, body: { error: NOT_CHIEF_OF_STAFF } });
    expect([...d.sent, ...other.sent]).toEqual([]);
  });

  it("passes on what the site refuses", async () => {
    const r = await automationsCall(deps({ status: "error", message: "Only the owner can change the automations. Nothing was changed." }), "switch-off", "cos", "clerk@acme.co", WORDS);
    expect(r).toEqual({ status: 400, body: { error: "Only the owner can change the automations. Nothing was changed." } });
    const none: VatDeps = { isChief: async () => true, gateway: async () => undefined };
    expect((await automationsCall(none, "list", "cos", OWNER, {})).status).toBe(503);
  });

  it("tells the chief of staff how", () => {
    expect(CHIEF_OF_STAFF_INSTRUCTIONS).toContain("All are off until the owner switches them on in the app (Profile, More, Automations)");
    expect(CHIEF_OF_STAFF_INSTRUCTIONS).not.toContain("switch_on_automation");
  });
});
