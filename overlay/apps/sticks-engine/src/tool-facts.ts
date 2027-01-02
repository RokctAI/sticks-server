// Tool facts (Ray 2026-12-11, agent #1136): a task's SIZE is not its difficulty. "Get me 2000 businesses around me"
// is a short ask but a long job, and a bigger model would make the same calls at a higher price. So each tool declares
// how many items one call brings back and whether it is read-only or irreversible, and the harness does the maths
// from the person's ask before the work runs: 2000 wanted / 20 per call = about 100 calls.
//  - Over JOB_CALLS: it becomes a job. The Stick splits it into batches on the board and gets an OK on the cost first:
//    the owner in an owner-run company (an Allow on a record card in the chat); in Operator mode the Stick that
//    runs the company decides inside its "buy" approval limit, and only a job above that goes to the shareholders.
//  - Irreversible tools keep their confirm rules as they are; nothing here loosens them. They are what the second look
//    (second-look.ts) checks: what reaches somebody at once (an email, an invite, a post, a call), and what is deleted or
//    handed in for good. Every tool of a connected app that writes has a line here; one without a line counts as
//    irreversible until somebody gives it one (agent queue item 1155).
// The facts live in the engine beside the tool catalogue (stick-tools.ts), because many tools (email, tenders,
// plugins) are not Pulsar's. Pulsar's roles still decide which tools a Stick may use at all.

export type ToolFacts = {
  perCall: number;
  readOnly: boolean;
  irreversible?: boolean;
  /** It makes an invoice in the business's other bookkeeping app, as an Accounts write does in Pulsar. */
  money?: boolean;
  /** The argument with the people it reaches: without anybody in it the step stays with its owner. */
  reaches?: string;
};

export const JOB_CALLS = 60;
/** Rough rand cost of one tool call round trip on Haiku, for the owner's estimate. Override: STICKS_RAND_PER_CALL. */
export const DEFAULT_RAND_PER_CALL = 0.15;

const ONE_WRITE: ToolFacts = { perCall: 1, readOnly: false };
const FOR_GOOD: ToolFacts = { ...ONE_WRITE, irreversible: true };
const INVOICE: ToolFacts = { ...ONE_WRITE, money: true };
const EVENT: ToolFacts = { ...ONE_WRITE, reaches: "attendees" };

export const TOOL_FACTS: Readonly<Record<string, ToolFacts>> = {
  pulsar_find: { perCall: 20, readOnly: true },
  pulsar_get: { perCall: 1, readOnly: true },
  pulsar_create: ONE_WRITE,
  pulsar_update: ONE_WRITE,
  pulsar_submit: FOR_GOOD,
  archive_project: ONE_WRITE,
  delete_project: FOR_GOOD,
  send_paper: FOR_GOOD,
  save_products: ONE_WRITE,
  record_sale: ONE_WRITE,
  email_search: { perCall: 20, readOnly: true },
  email_read: { perCall: 1, readOnly: true },
  email_open_file: { perCall: 1, readOnly: true },
  email_senders: { perCall: 50, readOnly: true },
  email_send: FOR_GOOD,
  email_move: { perCall: 1, readOnly: false },
  email_unsubscribed: { perCall: 50, readOnly: true },
  email_undo_unsubscribe: { perCall: 1, readOnly: false },
  email_unsubscribe: FOR_GOOD,
  owner_free_time: { perCall: 1, readOnly: true },
  // One, not five: a long list is never a job for it (places.ts).
  find_places: { perCall: 1, readOnly: true },
  business_figures: { perCall: 1, readOnly: true },
  bbbee_affidavit: { perCall: 1, readOnly: false },
  labour_paper: { perCall: 1, readOnly: false },
  tenders_read: { perCall: 1, readOnly: true },
  tenders_pack: { perCall: 1, readOnly: false },
  tenders_submit: FOR_GOOD,
  // The apps a person connected (plugins/). An event with nobody invited, a label and a file in their own Drive can be undone.
  gmail_send: FOR_GOOD,
  gmail_unsubscribe: FOR_GOOD,
  gmail_sort: ONE_WRITE,
  gmail_undo_unsubscribe: ONE_WRITE,
  m365_send_mail: FOR_GOOD,
  m365_create_event: EVENT,
  calendar_create_event: EVENT,
  gdrive_create_folder: ONE_WRITE,
  gdrive_create_text_file: ONE_WRITE,
  slack_post_message: FOR_GOOD,
  slack_reply_thread: FOR_GOOD,
  linkedin_profile: { perCall: 1, readOnly: true },
  linkedin_post: FOR_GOOD,
  whatsapp_send_text: FOR_GOOD,
  whatsapp_send_template: FOR_GOOD,
  whatsapp_send_file: FOR_GOOD,
  qbo_create_customer: ONE_WRITE,
  qbo_create_invoice: INVOICE,
  sage_create_customer: ONE_WRITE,
  sage_create_invoice: INVOICE,
  xero_create_invoice: INVOICE,
  // GitHub: what others read at once, and a merge, which can put code live. A job's own branch and draft are not.
  github_create_issue: FOR_GOOD,
  github_comment_on_issue: FOR_GOOD,
  github_merge_pull_request: FOR_GOOD,
  // Answered by the run itself and not by the engine: these come by patch 0136.
  send_email: FOR_GOOD,
  delete_email: FOR_GOOD,
  send_mac_message: FOR_GOOD,
  place_call: FOR_GOOD,
};

export const namesSomebody = (v: unknown): boolean => (Array.isArray(v) ? v.some(namesSomebody) : typeof v === "string" ? v.trim() !== "" : v !== undefined && v !== null);

/** Facts for a call: the declared ones, with a find's own page size when it sends one (Pulsar caps it at 100), and for
 * good when it reaches people. */
export function factsFor(tool: string, args: Record<string, unknown> = {}): ToolFacts {
  const base = (Object.hasOwn(TOOL_FACTS, tool) ? TOOL_FACTS[tool] : undefined) ?? ONE_WRITE;
  if (base.reaches && namesSomebody(args[base.reaches])) return { ...base, irreversible: true };
  const limit = Number(args.limit);
  if (base.readOnly && Number.isFinite(limit) && limit > 0) return { ...base, perCall: Math.min(Math.floor(limit), 100) };
  return base;
}

const NUMBER_WORDS = /(\d[\d\s,.  ]*\d|\d)\s*(k|thousand|hundred)?\b/gi;
const NOT_A_COUNT = /^(?:r|\$|zar|usd)$|%/i;

/** The biggest count the person asks for ("2000 businesses", "5k leads", "every customer" is unknown: undefined).
 *  Years, money and percentages are not counts. */
export function askedQuantity(task: string): number | undefined {
  let best: number | undefined;
  for (const m of task.matchAll(NUMBER_WORDS)) {
    const before = task.slice(Math.max(0, (m.index ?? 0) - 4), m.index ?? 0).trim().split(/\s+/).pop() ?? "";
    const after = task.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 2);
    if (NOT_A_COUNT.test(before) || /^\s*%/.test(after) || /^r$/i.test(before.slice(-1))) continue;
    let n = Number(m[1]!.replace(/[\s,  ]/g, "").replace(/\.(?=\d{3}\b)/g, ""));
    if (!Number.isFinite(n)) continue;
    const unit = (m[2] ?? "").toLowerCase();
    if (unit === "k" || unit === "thousand") n *= 1000;
    if (unit === "hundred") n *= 100;
    if (!unit && n >= 1900 && n <= 2100 && /\b(in|of|since|by|year)\s*$/i.test(task.slice(0, m.index ?? 0))) continue;
    if (best === undefined || n > best) best = n;
  }
  return best;
}

export type Estimate = { quantity: number; perCall: number; calls: number; rand: number; big: boolean };

/** Calls the ask needs with this tool, or undefined when the ask names no count or the tool brings one item. */
export function estimate(task: string, tool: string, args: Record<string, unknown>, randPerCall = DEFAULT_RAND_PER_CALL): Estimate | undefined {
  const facts = factsFor(tool, args);
  if (!facts.readOnly || facts.perCall <= 1) return undefined;
  const quantity = askedQuantity(task);
  if (!quantity) return undefined;
  const calls = Math.ceil(quantity / facts.perCall);
  return { quantity, perCall: facts.perCall, calls, rand: Math.round(calls * randPerCall * 100) / 100, big: calls > JOB_CALLS };
}

/** Who says yes to the cost, and whether that is already settled. */
export type JobApproval =
  | { ok: true; by: "owner" | "operator"; note: string }
  | { ok: false; ask: "owner" | "shareholders"; reply: string };

export const JOB_CARD_TYPE = "Big job";

/** owner-run: an Allow on a "Big job" record card in this chat. Operator mode: the running Stick decides inside its
 *  "buy" limit; above it the shareholders are asked through the chief of staff's urgent path. */
export function jobApproval(
  e: Estimate,
  ctx: { operator: boolean; buyLimit?: number; allowedCard: boolean },
): JobApproval {
  const about = `about ${e.calls} calls (${e.quantity} items at ${e.perCall} per call), roughly R${e.rand.toFixed(2)}`;
  if (ctx.allowedCard) return { ok: true, by: ctx.operator ? "operator" : "owner", note: `Big job allowed: ${about}.` };
  if (ctx.operator) {
    if ((ctx.buyLimit ?? 0) >= e.rand) return { ok: true, by: "operator", note: `Big job inside your buy limit: ${about}. Mention it in the next brief.` };
    return {
      ok: false,
      ask: "shareholders",
      reply: `This is a big job: ${about}, above your buy limit. Do not start it. Put it to the shareholders through your urgent path with the cost, then ask with ask_to_confirm_record (module projects, action create, record type "${JOB_CARD_TYPE}"). Start once it is allowed.`,
    };
  }
  return {
    ok: false,
    ask: "owner",
    reply: `This is a big job: ${about}. Do not start it yet. Ask the person with ask_to_confirm_record (module projects, action create, record type "${JOB_CARD_TYPE}", the cost in the fields). Once allowed, add one board ticket per batch and work through them.`,
  };
}

/** True when this chat has an allowed "Big job" card from the last day. */
export async function hasAllowedJobCard(query: (t: string, v?: unknown[]) => Promise<unknown[]>, threadId: string): Promise<boolean> {
  const rows = (await query(
    `SELECT 1 FROM sticks_record_requests WHERE thread_id = $1 AND decision = 'allow' AND record->>'type' = $2 AND created_at > now() - interval '1 day' LIMIT 1`,
    [threadId, JOB_CARD_TYPE],
  )) as unknown[];
  return rows.length > 0;
}
