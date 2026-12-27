import { describe, expect, it } from "vitest";
import { buildApprovalAskBlock } from "../../../packages/adapters/src/approvals/approval-ask.ts";
import { toolAllowsStandingApproval, toolAsksInEveryMode, toolRequiresApproval } from "../../../packages/core/src/runs/action-approval.ts";
import { answersByKey, NO_OWNER_ASKED, NOT_TOP_STICK, PLAN_ANSWERS_PLUGIN, PLAN_QUESTIONS_CMD, PLAN_QUESTIONS_PATH, PLAN_SAVE_CMD, PLAN_SAVE_PATH, planAnswersCall, TOO_LONG, type PlanAnswersDeps } from "./plan-answers.js";
import { hiddenStickTools, pluginOn, stickToolRequest } from "./stick-tools.js";

const OWNER = "owner@acme.co";
const ANSWERS = [{ key: "vision", answer: " A school in every town " }, { key: "currency", answer: "ZAR" }];

function deps(answer: unknown, top = true) {
  const sent: unknown[] = [];
  const d: PlanAnswersDeps = {
    isTop: async () => top,
    gateway: async (stick, who) => async (cmd, payload) => {
      sent.push({ stick, who, cmd, payload });
      return answer;
    },
  };
  return { ...d, sent };
}

describe("the onboarding questions in the chief of staff's own chat (queue item 991)", () => {
  it("are two tools every run has; the owner reads the answers before they are saved, the questions ask nothing", () => {
    expect(pluginOn(PLAN_ANSWERS_PLUGIN, new Set())).toBe(true);
    expect(hiddenStickTools(new Set())).not.toContain("business_plan_save");
    expect(toolRequiresApproval("business_plan_save", false)).toBe(true);
    expect(toolRequiresApproval("business_plan_questions", false)).toBe(false);
    expect(stickToolRequest("business_plan_save", { answers: ANSWERS }, { stickId: "cos", threadId: "t1" }, new Set())).toMatchObject({ plugin: PLAN_ANSWERS_PLUGIN, method: "POST", path: PLAN_SAVE_PATH });
    expect(stickToolRequest("business_plan_questions", {}, { stickId: "cos", threadId: "t1" }, new Set())).toMatchObject({ method: "POST", path: PLAN_QUESTIONS_PATH });
  });

  it("shows the owner every answer whole on the card, in every approval mode, with no standing yes", () => {
    expect(toolAsksInEveryMode("business_plan_save")).toBe(true);
    expect(toolAllowsStandingApproval("business_plan_save")).toBe(false);
    const long = `${"word ".repeat(1800)}the end`;
    const card = buildApprovalAskBlock("e1", "business_plan_save", { answers: [{ key: "core_values", answer: "Honest" }, { key: "vision", answer: long }] }, []) as unknown as { text: string; detail: string; actions: { id: string }[] };
    expect(card.text).toBe("Save these answers as your business plan?");
    expect(card.detail).toBe(`Core values: Honest\n\nVision: ${long}`);
    expect(card.actions.map((a) => a.id)).toEqual(["allow", "deny"]);
  });

  it("saves nothing that the card could not show whole", async () => {
    const d = deps({ status: "success" });
    expect(await planAnswersCall(d, "save", "cos", OWNER, { answers: [{ key: "vision", answer: "x".repeat(12_000) }] })).toEqual({ status: 400, body: { error: TOO_LONG } });
    expect(d.sent).toEqual([]);
  });

  it("sends the answers to the business's site by key, with the person who asked", async () => {
    const d = deps({ status: "success", saved: ["vision", "currency"], done: true, vat: "not_registered" });
    const r = await planAnswersCall(d, "save", "cos", OWNER, { answers: ANSWERS });
    expect(r).toEqual({ status: 200, body: { saved: ["vision", "currency"], done: true, vat: "not_registered" } });
    expect(d.sent).toEqual([{ stick: "cos", who: OWNER, cmd: PLAN_SAVE_CMD, payload: { answers: { vision: "A school in every town", currency: "ZAR" } } }]);
  });

  it("gives the questions with what is saved so far", async () => {
    const body = { done: false, questions: [{ key: "vision", question: "Where to?", required: true, answer: null }], still_needed: ["vision"] };
    const d = deps(body);
    expect(await planAnswersCall(d, "questions", "cos", OWNER, {})).toEqual({ status: 200, body });
    expect(d.sent).toEqual([{ stick: "cos", who: OWNER, cmd: PLAN_QUESTIONS_CMD, payload: {} }]);
  });

  it("refuses any other Stick and a run nobody asked for, before the site is asked", async () => {
    const other = deps({ status: "success" }, false);
    expect(await planAnswersCall(other, "save", "clerk", OWNER, { answers: ANSWERS })).toEqual({ status: 403, body: { error: NOT_TOP_STICK } });
    const alone = deps({ status: "success" });
    expect(await planAnswersCall(alone, "save", "cos", undefined, { answers: ANSWERS })).toEqual({ status: 403, body: { error: NO_OWNER_ASKED } });
    expect([...other.sent, ...alone.sent]).toEqual([]);
  });

  it("passes on what is still open, and the site's refusal when the person is not the owner", async () => {
    const open = await planAnswersCall(deps({ status: "refused", message: "Still needed: goals.", still_needed: ["goals"] }), "save", "cos", OWNER, { answers: ANSWERS });
    expect(open).toEqual({ status: 400, body: { error: "Still needed: goals.", still_needed: ["goals"] } });
    const staff = await planAnswersCall(deps({ status: "error", message: "Only the owner can set up the plan." }), "save", "cos", "clerk@acme.co", { answers: ANSWERS });
    expect(staff).toEqual({ status: 403, body: { error: "Only the owner can set up the plan." } });
    expect((await planAnswersCall(deps(undefined), "questions", "cos", OWNER, {})).status).toBe(403);
  });

  it("takes only a list of keys and answers", async () => {
    expect(answersByKey([{ key: "vision", answer: "x" }])).toEqual({ vision: "x" });
    for (const bad of [undefined, "vision", { vision: "x" }, [{ key: "vision" }], [null]]) expect(answersByKey(bad)).toBeUndefined();
    const d = deps({ status: "success" });
    expect((await planAnswersCall(d, "save", "cos", OWNER, { answers: { vision: "x" } })).status).toBe(400);
    expect(d.sent).toEqual([]);
  });
});
