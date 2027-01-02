// Stick tools (the plugin_draft gap, Dec 2026). The engine's built-in plugins were stored in plugin_draft but nothing
// ever offered them to a Stick. Patch 0027 gives every Stick run these tools as upstream built-ins; each call comes
// here over loopback with the engine secret, the Stick's id and the chat's id taken from the run (never from the
// model). This module turns one call into a request on the engine's own route for that plugin operation, which then
// runs in-process with the same checks it always had (Pulsar token, tenant, plan gating).
//
// Which tools a Stick may use:
// - SYSTEM plugins (calculator, credits-look, duty, goal, record-confirm, company-vat, business-details, call-card, first-number, bring-over, business-plan, automations, mail-tracking, bbbee, drafts, claude-code, chief-talk, project-clearing, send-paper, save-products, record-sale, places) are the engine's own and always on.
// - The Pulsar areas and documents come with Pulsar and are always on (PULSAR_SDK_PLUGINS); Pulsar's own roles say which
//   Stick may do what.
// - tenders and email are ours and stored as approved at start (plugin-seed.ts seedOwnPlugin). A mailbox is its own
//   person's: a run is offered the email tools only when whoever asked has connected one (connected-apps.ts).
// - The business's plan leaves tenders, email and documents out where it does not have them (PLAN_PLUGINS).
// - github needs its plugin_draft row approved, which it is from the start, and the App's secrets on this server.
// A draft in plugin_draft is never callable, and nothing in the product approves one: a plugin of our own that waits as
// a draft reaches no Stick (agent queue items 963 and 1011).
// Tool names and the patch's definitions are checked against the plugin documents in stick-tools.test.ts.
import { AUTOMATIONS_PLUGIN, automationsPluginDocument } from "./automations.js";
import { BBBEE_PLUGIN, bbbeePluginDocument } from "./bbbee.js";
import { BRING_OVER_PLUGIN, BRING_OVER_TOOL, bringOverPluginDocument } from "./bring-over.js";
import { BUSINESS_DETAILS_PLUGIN, BUSINESS_DETAILS_TOOL, businessDetailsPluginDocument } from "./business-details.js";
import { CALL_CARD_PLUGIN, CALL_CARD_TOOL, callCardPluginDocument } from "./call-card.js";
import { calculatorPluginDocument } from "./calculator.js";
import { ANSWER_CHIEF_TOOL, ANSWER_SENIOR_TOOL, ASK_CHIEF_TOOL, CHIEF_TALK_PLUGIN, chiefTalkPluginDocument } from "./chief-talk.js";
import { CLAUDE_CODE_PLUGIN, CLAUDE_CODE_TOOL, claudeCodePluginDocument } from "./claude-team.js";
import { COMPANY_VAT_PLUGIN, companyVatPluginDocument } from "./company-vat.js";
import { CREDITS_LOOK_PLUGIN, CREDITS_LOOK_TOOL, creditsLookPluginDocument } from "./credits-look.js";
import { dutyPluginDocument } from "./duty.js";
import { GITHUB_OPS } from "./github-app.js";
import { emailPluginDocument, EMAIL_PLUGIN_NAME } from "./email-plugin.js";
import { FIRST_NUMBER_PLUGIN, FIRST_NUMBER_TOOL, firstNumberPluginDocument } from "./first-number.js";
import { goalPluginDocument } from "./keep-going-wiring.js";
import { TRACKING_PLUGIN, trackingPluginDocument } from "./mail-tracking.js";
import { OWNER_TIME_PLUGIN, OWNER_TIME_TOOL, ownerTimePluginDocument } from "./owner-time.js";
import { areaPluginDocument, DOCUMENTS_AREA, pluginName, PULSAR_AREAS } from "./pulsar-plugin-docs.js";
import { ARCHIVE_PROJECT_TOOL, DELETE_PROJECT_TOOL, PROJECT_CLEARING_PLUGIN, projectClearingPluginDocument } from "./project-clearing.js";
import { recordConfirmPluginDocument } from "./record-requests.js";
import { RECORD_SALE_PLUGIN, RECORD_SALE_TOOL, recordSalePluginDocument } from "./record-sale.js";
import { SAVE_PRODUCTS_PLUGIN, SAVE_PRODUCTS_TOOL, saveProductsPluginDocument } from "./save-products.js";
import { SEND_PAPER_PLUGIN, SEND_PAPER_TOOL, sendPaperPluginDocument } from "./send-paper.js";
import { tendersPluginDocument, TENDERS_PLUGIN_NAME } from "./tenders-plugin.js";
import { FIGURES_PLUGIN, FIGURES_TOOL, figuresPluginDocument } from "./business-figures.js";
import { FIND_PLACES_TOOL, PLACES_PLUGIN, placesPluginDocument } from "./places.js";
import { PLAN_ANSWERS_PLUGIN, planAnswersPluginDocument } from "./plan-answers.js";
import { PLUGIN_TOOL_NAMES } from "./plugin-tools.js";
import { BUSINESS_JOBS_PLUGIN, businessJobsPluginDocument } from "./room-jobs.js";
import { ROOMS_PLUGIN, roomsPluginDocument } from "./rooms.js";
import { WEEKLY_BRIEFING_PLUGIN, weeklyBriefingPluginDocument } from "./weekly-briefing.js";
import { DRAFTS_PLUGIN, draftsPluginDocument } from "./wakes.js";

/** Only used to build the documents; calls never leave the engine. */
const LOCAL = "https://engine.local";

// pulsar-plan: every company has its Plan On A Page, so every Stick may read it (writes: plan-editor.ts).
// company-vat: the chief of staff keeps the business's VAT number on the owner's word (company-vat.ts).
// business-details: the business's own website, app and phone number, as the person typed them (business-details.ts).
// call-card: a Stick asks the person it works for to call somebody, on a card (call-card.ts).
// first-number: the number a business's first quote or invoice gets, as the person answered (first-number.ts).
// bring-over: the lists of another system that a business brings along, handed in for a person to look over (bring-over.ts).
// business-plan: the chief of staff asks the owner the onboarding questions where nobody did (plan-answers.ts).
// automations: the chief of staff switches the messages to customers on and off for the owner (automations.ts).
// mail-tracking: a Stick waits for an email without looking for it (mail-tracking.ts).
// credits-look: a Stick looks up its business's credits (credits-look.ts).
// bbbee: the likely B-BBEE level and the affidavit to swear, never signed (bbbee.ts, skill B-BBEE).
// rooms: the Stick an owner picked hands in its answer to another business (rooms.ts).
// business-jobs: the chief of staff passes work between businesses of one owner (room-jobs.ts).
// weekly-briefing: the chiefs of staff brief the senior one once a week (weekly-briefing.ts).
// drafts: a Stick that Pulsar woke hands in the letter it was asked for (wakes.ts).
// claude-code: the hub's dev lead and security reviewer only, once the platform's administrator connected it (claude-team.ts).
// chief-talk: the senior chief of staff and the chiefs of the same owner's businesses (chief-talk.ts).
// project-clearing: projects are archived or deleted on a person's word, a delete after their yes on a card (project-clearing.ts).
// send-paper: a quote or an invoice goes to its customer as its PDF, after the person's yes on a card (send-paper.ts).
// save-products: products are added, or get a new price or name, after the person's yes on a card (save-products.ts).
// record-sale: a sale that a person tells a Stick is written down with its money, corrected or taken back, after their yes on a card (record-sale.ts).
// owner-time: the chief of staff looks up when the owner who asks is free (owner-time.ts).
// business-figures: sales, debts, bills and money, counted by Pulsar for the person the Stick works for (business-figures.ts).
// places: businesses and places by location, from Google Maps through Pulsar (places.ts); offered only where Pulsar has the key.
export const SYSTEM_PLUGINS = ["calculator", CREDITS_LOOK_PLUGIN, "duty", "goal", "record-confirm", "pulsar-plan", COMPANY_VAT_PLUGIN, BUSINESS_DETAILS_PLUGIN, CALL_CARD_PLUGIN, FIRST_NUMBER_PLUGIN, BRING_OVER_PLUGIN, PLAN_ANSWERS_PLUGIN, AUTOMATIONS_PLUGIN, TRACKING_PLUGIN, BBBEE_PLUGIN, ROOMS_PLUGIN, BUSINESS_JOBS_PLUGIN, WEEKLY_BRIEFING_PLUGIN, DRAFTS_PLUGIN, OWNER_TIME_PLUGIN, CLAUDE_CODE_PLUGIN, CHIEF_TALK_PLUGIN, PROJECT_CLEARING_PLUGIN, SEND_PAPER_PLUGIN, SAVE_PRODUCTS_PLUGIN, RECORD_SALE_PLUGIN, PLACES_PLUGIN, FIGURES_PLUGIN] as const;

type Entry = { plugin: string; document: (url: string) => unknown; operationId: string };

const fixed = (plugin: string, document: (url: string) => unknown, ops: string[]): [string, Entry][] =>
  ops.map((operationId) => [operationId, { plugin, document, operationId }]);

/** Every Stick tool except the five Pulsar area tools, by tool name (= the plugin's operationId). */
export const STICK_TOOLS: ReadonlyMap<string, Entry> = new Map([
  ...fixed("calculator", calculatorPluginDocument, ["calculate"]),
  ...fixed(CREDITS_LOOK_PLUGIN, creditsLookPluginDocument, [CREDITS_LOOK_TOOL]),
  ...fixed("duty", dutyPluginDocument, ["set_duty"]),
  ...fixed(COMPANY_VAT_PLUGIN, companyVatPluginDocument, ["set_vat_number"]),
  ...fixed(BUSINESS_DETAILS_PLUGIN, businessDetailsPluginDocument, [BUSINESS_DETAILS_TOOL]),
  ...fixed(CALL_CARD_PLUGIN, callCardPluginDocument, [CALL_CARD_TOOL]),
  ...fixed(FIRST_NUMBER_PLUGIN, firstNumberPluginDocument, [FIRST_NUMBER_TOOL]),
  ...fixed(BRING_OVER_PLUGIN, bringOverPluginDocument, [BRING_OVER_TOOL]),
  ...fixed(PLAN_ANSWERS_PLUGIN, planAnswersPluginDocument, ["business_plan_questions", "business_plan_save"]),
  ...fixed(AUTOMATIONS_PLUGIN, automationsPluginDocument, ["list_automations", "switch_on_automation", "switch_off_automation", "leave_out_of_automations"]),
  ...fixed(ROOMS_PLUGIN, roomsPluginDocument, ["hand_in_answer"]),
  ...fixed(BUSINESS_JOBS_PLUGIN, businessJobsPluginDocument, ["business_job"]),
  ...fixed(WEEKLY_BRIEFING_PLUGIN, weeklyBriefingPluginDocument, ["weekly_brief"]),
  ...fixed(OWNER_TIME_PLUGIN, ownerTimePluginDocument, [OWNER_TIME_TOOL]),
  ...fixed(PLACES_PLUGIN, placesPluginDocument, [FIND_PLACES_TOOL]),
  ...fixed(FIGURES_PLUGIN, figuresPluginDocument, [FIGURES_TOOL]),
  ...fixed(CLAUDE_CODE_PLUGIN, claudeCodePluginDocument, [CLAUDE_CODE_TOOL]),
  ...fixed(CHIEF_TALK_PLUGIN, chiefTalkPluginDocument, [ASK_CHIEF_TOOL, ANSWER_SENIOR_TOOL, ANSWER_CHIEF_TOOL]),
  ...fixed(PROJECT_CLEARING_PLUGIN, projectClearingPluginDocument, [ARCHIVE_PROJECT_TOOL, DELETE_PROJECT_TOOL]),
  ...fixed(SEND_PAPER_PLUGIN, sendPaperPluginDocument, [SEND_PAPER_TOOL]),
  ...fixed(SAVE_PRODUCTS_PLUGIN, saveProductsPluginDocument, [SAVE_PRODUCTS_TOOL]),
  ...fixed(RECORD_SALE_PLUGIN, recordSalePluginDocument, [RECORD_SALE_TOOL]),
  ...fixed(TRACKING_PLUGIN, trackingPluginDocument, ["track_email"]),
  ...fixed(BBBEE_PLUGIN, bbbeePluginDocument, ["bbbee_affidavit"]),
  ...fixed(DRAFTS_PLUGIN, draftsPluginDocument, ["hand_in_draft"]),
  ...fixed("goal", goalPluginDocument, ["set_goal", "complete_goal"]),
  ...fixed("record-confirm", recordConfirmPluginDocument, ["ask_to_confirm_record", "get_record_answer"]),
  ...fixed(EMAIL_PLUGIN_NAME, emailPluginDocument, ["email_search", "email_read", "email_open_file", "email_folders", "email_senders", "email_unsubscribe", "email_unsubscribed", "email_undo_unsubscribe", "email_move", "email_send"]),
  ...fixed(TENDERS_PLUGIN_NAME, tendersPluginDocument, ["tenders_prefs", "tenders_read", "tenders_checklist", "tenders_pack", "tenders_plan", "tenders_keep", "tenders_kept", "tenders_submit", "tenders_submitted", "tenders_equity"]),
  ...fixed(pluginName(DOCUMENTS_AREA), (url) => areaPluginDocument(DOCUMENTS_AREA, url), ["documents_types", "documents_parse", "documents_result"]),
]);

/** One tool per verb over every Pulsar area; `area` picks the area's plugin. */
export const PULSAR_VERBS = ["find", "get", "create", "update", "submit"] as const;
export const PULSAR_TOOL_NAMES = PULSAR_VERBS.map((verb) => `pulsar_${verb}`);
export const PULSAR_TOOL_AREAS = Object.keys(PULSAR_AREAS).filter((area) => area !== DOCUMENTS_AREA);

/** GitHub through the Sticks GitHub App (github-app.ts): github_<op>, answered by /internal/github/<op>. The two code
 * job tools (code-jobs.ts) are kept with the run that asks, so the route of the tools answers them itself. */
export const GITHUB_PLUGIN = "github";
export const CODE_JOB_TOOL_NAMES = ["github_start_code_job", "github_finish_code_job"];
export const GITHUB_TOOL_NAMES = [...CODE_JOB_TOOL_NAMES, ...GITHUB_OPS.map((op) => `github_${op}`)];

export const ALL_STICK_TOOL_NAMES = [...STICK_TOOLS.keys(), ...PULSAR_TOOL_NAMES, ...GITHUB_TOOL_NAMES, ...PLUGIN_TOOL_NAMES];

export class StickToolError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404) {
    super(message);
  }
}

export type EngineRequest = { plugin: string; method: "GET" | "POST"; path: string; body?: Record<string, unknown> };

/** Ids the engine injects; whatever the model sent under these names is replaced. */
const ID_KEYS = ["stick", "thread", "stick_id", "thread_id"];

/**
 * Turns one tool call into the engine request for its plugin operation. Stick and chat come from the run.
 * `approved` is the set of plugin names approved in plugin_draft.
 */
export function stickToolRequest(
  tool: string,
  rawArgs: unknown,
  ids: { stickId: string; threadId: string },
  approved: ReadonlySet<string>,
): EngineRequest {
  const args: Record<string, unknown> = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...(rawArgs as Record<string, unknown>) } : {};
  if (GITHUB_TOOL_NAMES.includes(tool)) {
    if (!pluginOn(GITHUB_PLUGIN, approved)) {
      throw new StickToolError("The github plugin is not switched on for this company. A Sticks Admin approves it in Plugins. Nothing was done.", 403);
    }
    for (const key of ID_KEYS) delete args[key];
    return { plugin: GITHUB_PLUGIN, method: "POST", path: `/internal/github/${tool.slice("github_".length)}`, body: args };
  }
  // Plugins repo tools (plugin-tools.ts, patch 0040): curated by us, so no plugin_draft approval. Each person connects
  // their own account on the Connectors screen; the tenant's plan is checked on the route.
  if (PLUGIN_TOOL_NAMES.includes(tool)) {
    for (const key of ID_KEYS) delete args[key];
    return { plugin: "plugins", method: "POST", path: `/internal/plugin-tools/${tool}`, body: args };
  }
  let entry = STICK_TOOLS.get(tool);
  if (!entry && PULSAR_TOOL_NAMES.includes(tool)) {
    const area = String(args.area ?? "");
    delete args.area;
    if (!PULSAR_TOOL_AREAS.includes(area)) throw new StickToolError(`area must be one of: ${PULSAR_TOOL_AREAS.join(", ")}`, 400);
    entry = { plugin: pluginName(area), document: (url) => areaPluginDocument(area, url), operationId: `${area}_${tool.slice("pulsar_".length)}` };
  }
  if (!entry) throw new StickToolError(`unknown tool ${tool}`, 404);
  if (!pluginOn(entry.plugin, approved)) {
    throw new StickToolError(`The ${entry.plugin} plugin is not switched on for this company. A Sticks Admin approves it in Plugins. Nothing was done.`, 403);
  }
  const op = findOperation(entry.document(LOCAL), entry.operationId);
  if (!op) throw new StickToolError(`unknown operation ${entry.operationId}`, 404);
  for (const key of ID_KEYS) delete args[key];
  let path = op.path;
  for (const name of op.pathParams) {
    const value = String(args[name] ?? "");
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) throw new StickToolError(`${name} is required`, 400);
    path = path.replace(`{${name}}`, encodeURIComponent(value));
    delete args[name];
  }
  if (op.method === "GET") {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(args)) if (v !== undefined && v !== null) q.set(k, typeof v === "string" ? v : JSON.stringify(v));
    q.set("stick", ids.stickId);
    q.set("thread", ids.threadId);
    return { plugin: entry.plugin, method: "GET", path: `${path}?${q}` };
  }
  return { plugin: entry.plugin, method: "POST", path, body: { ...args, stick_id: ids.stickId, thread_id: ids.threadId } };
}

/** The Pulsar SDK plugins (pulsar-crm, pulsar-accounts, ..., and the document reader). They come with Pulsar itself, so
 * they are on by default for any company running Pulsar: no Sticks Admin has to approve them (Ray 2026-12-15). The plan
 * still gates the routes. */
export const PULSAR_SDK_PLUGINS = Object.keys(PULSAR_AREAS).concat(DOCUMENTS_AREA).map((area) => pluginName(area));

/** Plugins a business is only offered when its plan has them: tools that would only refuse are not shown. */
export const PLAN_PLUGINS: readonly string[] = [TENDERS_PLUGIN_NAME, EMAIL_PLUGIN_NAME, pluginName(DOCUMENTS_AREA)];
export const toolsOf = (plugin: string): string[] => [...STICK_TOOLS].filter(([, e]) => e.plugin === plugin).map(([name]) => name);

export function pluginOn(plugin: string, approved: ReadonlySet<string>): boolean {
  return (SYSTEM_PLUGINS as readonly string[]).includes(plugin) || (PULSAR_SDK_PLUGINS as readonly string[]).includes(plugin) || approved.has(plugin);
}

/** The tool names a Stick's run should NOT get, given the approved plugins (patch 0027 hides these). */
export function hiddenStickTools(approved: ReadonlySet<string>, github: { configured: boolean } = { configured: false }): string[] {
  const hidden = [...STICK_TOOLS].filter(([, e]) => !pluginOn(e.plugin, approved)).map(([name]) => name);
  const anyArea = PULSAR_TOOL_AREAS.some((area) => pluginOn(pluginName(area), approved));
  if (!anyArea) hidden.push(...PULSAR_TOOL_NAMES);
  // GitHub needs the plugin on and the App's secrets on this server. A company that has not installed the App yet still
  // sees the tools, and a call tells the Stick to ask the owner to connect GitHub.
  if (!github.configured || !approved.has(GITHUB_PLUGIN)) hidden.push(...GITHUB_TOOL_NAMES);
  return hidden;
}

type Operation = { method: "GET" | "POST"; path: string; pathParams: string[] };

/** Method and path of one operation in an OpenAPI document. */
export function findOperation(document: unknown, operationId: string): Operation | undefined {
  const paths = (document as { paths?: Record<string, Record<string, { operationId?: string; parameters?: { name: string; in: string }[] }>> }).paths ?? {};
  for (const [path, item] of Object.entries(paths)) {
    for (const method of ["get", "post"] as const) {
      const op = item[method];
      if (op?.operationId !== operationId) continue;
      const pathParams = (op.parameters ?? []).filter((p) => p.in === "path").map((p) => p.name);
      return { method: method === "get" ? "GET" : "POST", path, pathParams };
    }
  }
  return undefined;
}

/** Approved plugin names from plugin_draft. A missing table means nothing is approved. */
export async function approvedPlugins(query: (text: string, values?: unknown[]) => Promise<unknown[]>): Promise<Set<string>> {
  try {
    const rows = (await query(`SELECT name FROM plugin_draft WHERE status = 'approved'`, [])) as { name: string }[];
    return new Set(rows.map((r) => r.name));
  } catch {
    return new Set();
  }
}
