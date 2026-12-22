// Ready-made messages a business sends its customers by itself: booking confirmations, invoice reminders (agent queue
// item 468; Ray 2026-12-22: "Build", to messages whose fixed words the owner approves once). They run in Pulsar's own
// automation workflows (core pulsar ready_automations), never in a Stick. The owner switches them on in the app, or asks
// their chief of staff, which has four tools for it (patch 0088):
//   - list_automations, switch_on_automation, switch_off_automation, leave_out_of_automations: only the chief of staff (hiring.ts rules), and only
//     for a person who asked.
//   - Switching on always asks the owner on a card with the exact words, in every approval mode and with no "Always
//     allow" (action-approval and approval-ask, patch 0088). So the words must come with the call.
//   - The business's site takes it only when the person who asked is its owner (the engine's signed requester), keeps the
//     words with that yes, and sends no others.
import type { SqlQuery } from "./plugin-draft-store.js";
import { isChiefOfStaff, type VatDeps } from "./company-vat.js";

export const AUTOMATIONS_PLUGIN = "automations";
export const AUTOMATIONS_PATH = "/internal/automations";
export const AUTOMATION_ACTIONS = ["list", "switch-on", "switch-off", "leave-out"] as const;
export type AutomationAction = (typeof AUTOMATION_ACTIONS)[number];

const CMDS: Record<AutomationAction, string> = {
  list: "api.automations.list",
  "switch-on": "api.automations.switch_on",
  "switch-off": "api.automations.switch_off",
  "leave-out": "api.automations.leave_out",
};
export const NOT_CHIEF_OF_STAFF =
  "Only the chief of staff Stick looks after the messages that go to customers by themselves. Tell the chief of staff. Nothing was changed.";
export const NO_OWNER_WORD = "These change only on the owner's word. Ask the owner first. Nothing was changed.";

const text = (description: string) => ({ type: "string", description });
const post = (operationId: string, summary: string, properties: Record<string, unknown>, required: string[]) => ({
  post: {
    operationId,
    summary,
    requestBody: { required: true, content: { "application/json": { schema: { type: "object", required, properties } } } },
    responses: { "200": { description: "The automations as they stand now" } },
  },
});

export function automationsPluginDocument(engineUrl: string): unknown {
  const key = text("The automation's key from list_automations");
  return {
    openapi: "3.0.3",
    info: { title: "Messages to customers", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [`${AUTOMATIONS_PATH}/list`]: post("list_automations", "Chief of staff only, for the owner: the ready-made messages, their words and switches.", {}, []),
      [`${AUTOMATIONS_PATH}/switch-on`]: post(
        "switch_on_automation",
        "Chief of staff only, for the owner: switch one on with exactly these words, after the owner's yes to them.",
        { key, subject: text("The email's whole subject"), message: text("The email's whole text"), days: { type: "integer", description: "Only where the list gives days" } },
        ["key", "subject", "message"],
      ),
      [`${AUTOMATIONS_PATH}/switch-off`]: post("switch_off_automation", "Chief of staff only, for the owner: switch one off at once.", { key }, ["key"]),
      [`${AUTOMATIONS_PATH}/leave-out`]: post(
        "leave_out_of_automations",
        "Chief of staff only, for the owner: no more of these messages about one invoice or booking, or again.",
        { doctype: text("Sales Invoice or Appointment"), name: text("Its number in Pulsar"), on: { type: "boolean", description: "false lets them go out again" } },
        ["doctype", "name"],
      ),
    },
  };
}

type Row = Record<string, unknown>;
const LISTED = ["key", "group", "title", "when", "on", "approved", "subject", "message", "days", "fewest_days", "most_days", "sent", "last_sent", "blanks"];

/** What a Stick needs of the site's page; the rest (who approved, the usual words beside changed ones) stays out. */
function forStick(page: Row): Row {
  const rows = Array.isArray(page.automations) ? (page.automations as Row[]) : [];
  return {
    automations: rows.map((r) => Object.fromEntries(LISTED.filter((k) => r[k] !== undefined && r[k] !== null).map((k) => [k, r[k]]))),
    sent_as: page.sender,
    answers_go_to: page.answers_to,
  };
}

export type AutomationsReply = { status: 200 | 400 | 403 | 503; body: Row };

/** One automations call from a Stick's run. Pure apart from deps; tested. */
export async function automationsCall(deps: VatDeps, action: AutomationAction, stick: string, requestedBy: string | undefined, body: Row): Promise<AutomationsReply> {
  const payload: Row = {};
  if (action === "leave-out") {
    for (const field of ["doctype", "name"]) {
      if (typeof body[field] !== "string" || !(body[field] as string).trim())
        return { status: 400, body: { error: "Which one? Pass its doctype and its number. Nothing was changed." } };
      payload[field] = body[field];
    }
    payload.on = body.on === false ? 0 : 1;
  } else if (action !== "list") {
    payload.key = body.key;
    if (typeof body.key !== "string" || !body.key.trim()) return { status: 400, body: { error: "Which one? Pass its key from list_automations. Nothing was changed." } };
  }
  if (action === "switch-on") {
    for (const field of ["subject", "message"]) {
      if (typeof body[field] !== "string" || !(body[field] as string).trim())
        return { status: 400, body: { error: `Pass the whole ${field}, so the owner reads it before they say yes. Nothing was changed.` } };
      payload[field] = body[field];
    }
    if (body.days !== undefined && body.days !== null) payload.days = body.days;
  }
  if (!(await deps.isChief(stick))) return { status: 403, body: { error: NOT_CHIEF_OF_STAFF } };
  const who = (requestedBy ?? "").trim();
  if (!who) return { status: 403, body: { error: NO_OWNER_WORD } };
  const call = await deps.gateway(stick, who);
  if (!call) return { status: 503, body: { error: "This Stick has no Pulsar account yet. Nothing was changed." } };
  const answer = await call(CMDS[action], payload);
  if (answer && typeof answer === "object" && Array.isArray((answer as Row).automations)) return { status: 200, body: forStick(answer as Row) };
  if (action === "leave-out" && answer && typeof answer === "object" && typeof (answer as Row).left_out === "boolean")
    return { status: 200, body: { doctype: payload.doctype, name: payload.name, left_out: (answer as Row).left_out } };
  const said = answer && typeof answer === "object" ? (answer as Row).message : answer;
  const message = typeof said === "string" && said ? said : "Pulsar did not answer.";
  return { status: 400, body: { error: /Nothing was changed\.$/.test(message) ? message : `${message} Nothing was changed.` } };
}

export const automationsDeps = (sql: SqlQuery, gateway: VatDeps["gateway"]): VatDeps => ({ isChief: (s) => isChiefOfStaff(sql, s), gateway });
