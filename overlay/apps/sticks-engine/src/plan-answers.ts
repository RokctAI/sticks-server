// The onboarding questions in the chief of staff's own chat (agent queue item 991). A business that came out of the
// sign-up chat brings its plan along, and board and team meetings wait for that plan (onboarding-gate.ts). A business the
// hub made itself (Supacharge, Cortex Agency, Polaris) never had that chat, so its meetings never started. Its top Stick
// asks the owner the same questions and saves the answers in one go.
//   - Only the top Stick of the space (plan-editor.ts, as for the Plan On A Page), and only for the person who asked.
//   - The business's site takes it only when that person is the owner (agent api.sticks.save_business_plan_answers, with
//     the engine's signed requester), and saves nothing while a question the plan can't do without is open.
//   - The owner reads the answers on a card before they are saved (patch 0123).
import type { GatewayCall } from "./plugin-tools.js";

export const PLAN_ANSWERS_PLUGIN = "business-plan";
export const PLAN_QUESTIONS_PATH = "/internal/business-plan/questions";
export const PLAN_SAVE_PATH = "/internal/business-plan/answers";
export const PLAN_QUESTIONS_CMD = "api.sticks.business_plan_questions";
export const PLAN_SAVE_CMD = "api.sticks.save_business_plan_answers";

export const NOT_TOP_STICK =
  "Only the chief of staff Stick sets up the business plan. If the owner gave you answers for it, tell the chief of staff. Nothing was saved.";
export const NO_OWNER_ASKED =
  "The business plan is set up with the owner only. Ask the owner in this chat, and carry on once they answer. Nothing was saved.";

export const TOO_LONG =
  "These answers are too long to show the owner in one go. Shorten them with the owner, or save the ones that aren't needed yet afterwards. Nothing was saved.";
/** What the card shows whole (patch 0123: 12,000 characters, the questions' names included). */
const MAX_ON_CARD = 11_500;

const answers = {
  type: "array",
  items: {
    type: "object",
    required: ["key", "answer"],
    properties: { key: { type: "string", description: "The question's key" }, answer: { type: "string", description: "What the owner said" } },
  },
};

export function planAnswersPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Business plan answers", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [PLAN_QUESTIONS_PATH]: {
        post: {
          operationId: "business_plan_questions",
          summary: "Chief of staff only, with the owner: the questions a business's plan is made from, and the answers saved so far.",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: {} } } } },
          responses: { "200": { description: "done, questions (key, question, required, example, answer), still_needed" } },
        },
      },
      [PLAN_SAVE_PATH]: {
        post: {
          operationId: "business_plan_save",
          summary: "Chief of staff only, on the owner's word: save the owner's answers, all required ones together the first time.",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["answers"], properties: { answers } } } } },
          responses: { "200": { description: "saved (keys), done, vat" } },
        },
      },
    },
  };
}

export type PlanAnswersDeps = {
  /** Whether this Stick is the top one of its space (plan-editor.ts mayEditPlan). */
  isTop: (stick: string) => Promise<boolean>;
  gateway: (stick: string, requestedBy: string) => Promise<GatewayCall | undefined>;
};
export type PlanAnswersReply = { status: 200 | 400 | 403 | 503; body: Record<string, unknown> };

/** [{ key, answer }] as { key: answer }, or undefined when it is something else. A key given twice keeps the last. */
export function answersByKey(raw: unknown): Record<string, string> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const r of raw as Array<{ key?: unknown; answer?: unknown } | null>) {
    if (typeof r?.key !== "string" || typeof r.answer !== "string") return undefined;
    out[r.key.trim()] = r.answer.trim();
  }
  return out;
}

/** One call of either tool from a Stick's run. Pure apart from deps; tested. */
export async function planAnswersCall(
  deps: PlanAnswersDeps,
  action: "questions" | "save",
  stick: string,
  requestedBy: string | undefined,
  body: Record<string, unknown>,
): Promise<PlanAnswersReply> {
  const given = action === "save" ? answersByKey(body.answers) : {};
  if (!given) return { status: 400, body: { error: "answers must be a list of { key, answer }, both text. Nothing was saved." } };
  if (Object.entries(given).reduce((n, [k, v]) => n + k.length + v.length + 4, 0) > MAX_ON_CARD) return { status: 400, body: { error: TOO_LONG } };
  if (!(await deps.isTop(stick))) return { status: 403, body: { error: NOT_TOP_STICK } };
  const who = (requestedBy ?? "").trim();
  if (!who) return { status: 403, body: { error: NO_OWNER_ASKED } };
  const call = await deps.gateway(stick, who);
  if (!call) return { status: 503, body: { error: "This Stick has no Pulsar account yet. Nothing was saved." } };
  const answer = await call(action === "save" ? PLAN_SAVE_CMD : PLAN_QUESTIONS_CMD, action === "save" ? { answers: given } : {});
  const a = answer && typeof answer === "object" ? (answer as Record<string, unknown>) : {};
  if (action === "questions" && Array.isArray(a.questions)) return { status: 200, body: a };
  if (a.status === "success") return { status: 200, body: { saved: a.saved, done: a.done, vat: a.vat } };
  const message = typeof a.message === "string" && a.message ? a.message : typeof answer === "string" && answer ? answer : "Pulsar did not answer. Nothing was saved.";
  return { status: a.status === "refused" ? 400 : 403, body: { error: message, ...(Array.isArray(a.still_needed) ? { still_needed: a.still_needed } : {}) } };
}
