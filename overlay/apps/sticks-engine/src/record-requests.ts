// Record cards (Ray 11-21, "Approved as long as ai is not calculating totals"). Before a Stick creates, changes or
// submits a Pulsar record, it asks the person in chat. The card shows the record exactly as Pulsar returned it
// (amounts are Pulsar's formatted strings; neither the Stick nor the app adds anything up). The person answers
// allow or decline; a repeat answer is a no-op. An allow starts the Stick again in that chat (answerAndGoOn), so the
// yes is acted on at once; a decline starts nothing. Caller: the Sticks app record cards (agent#686) and the
// built-in "record-confirm" plugin a Stick uses to ask and then read the answer.
import type { SqlQuery } from "./plugin-draft-store.js";
import { CREDITS_REFUSED_ERRORS } from "./reliability.js";

export const RECORD_REQUESTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_record_requests (
  request_id text PRIMARY KEY,
  thread_id text NOT NULL,
  message_id text,
  module text NOT NULL,
  action text NOT NULL,
  record jsonb NOT NULL,
  decision text,
  answered_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  bot_id text,
  run_id text
)`;
/**
 * For a table from before these columns, once at the engine's start. bot_id: the Stick that asked (empty on older cards).
 * run_id: the run an allow started, so one that credits stopped is told again when they renew.
 */
export const RECORD_REQUESTS_STICK_SQL = `ALTER TABLE sticks_record_requests ADD COLUMN IF NOT EXISTS bot_id text, ADD COLUMN IF NOT EXISTS run_id text`;

export const MODULES = ["crm", "selling", "accounts", "stock", "hr", "projects"] as const;
export const ASKING_ACTIONS = ["create", "update", "submit"] as const;

export class RecordRequestError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 503) {
    super(message);
  }
}

type Field = { label: string; value: string; old?: string };
type Line = { item: string; qty: string; amount: string };
export type CardRecord = { type: string; id: string; title: string; url?: string; fields: Field[]; lines?: Line[]; total?: string; tax?: string };
export type RecordRequest = {
  requestId: string; threadId: string; messageId: string | null; module: string; action: string;
  record: CardRecord; decision: "allow" | "decline" | null; at: string; answeredAt: string | null;
  /** Who answered: the person who signed the record off (Ray 2026-12-12, "Signed off by" line). */
  answeredBy: string | null;
};

const str = (v: unknown): v is string => typeof v === "string";

/** Amounts must already be strings from Pulsar; a number means someone computed or reshaped it, so it is refused. */
export function validRecord(r: unknown): r is CardRecord {
  if (!r || typeof r !== "object") return false;
  const x = r as Record<string, unknown>;
  if (!str(x.type) || !str(x.id) || !str(x.title) || !Array.isArray(x.fields)) return false;
  if (x.url !== undefined && !(str(x.url) && /^https:\/\//.test(x.url))) return false;
  if (x.total !== undefined && !str(x.total)) return false;
  if (x.tax !== undefined && !str(x.tax)) return false;
  if (!x.fields.every((f) => f && str(f.label) && str(f.value) && (f.old === undefined || str(f.old)))) return false;
  if (x.lines !== undefined && !(Array.isArray(x.lines) && x.lines.every((l) => l && str(l.item) && str(l.qty) && str(l.amount)))) return false;
  return true;
}

function toRequest(r: Record<string, unknown>): RecordRequest {
  return {
    requestId: r.request_id as string, threadId: r.thread_id as string, messageId: (r.message_id as string) ?? null,
    module: r.module as string, action: r.action as string, record: r.record as CardRecord,
    decision: (r.decision as "allow" | "decline") ?? null,
    at: new Date(r.created_at as string).toISOString(),
    answeredAt: r.answered_at ? new Date(r.answered_at as string).toISOString() : null,
    answeredBy: (r.answered_by as string) ?? null,
  };
}

export async function createRecordRequest(query: SqlQuery, input: Record<string, unknown>, newId: () => string = () => crypto.randomUUID()): Promise<RecordRequest> {
  const { thread_id, message_id, module, action, record, stick_id } = input;
  if (!str(thread_id) || !thread_id) throw new RecordRequestError("thread_id is required", 400);
  if (message_id !== undefined && !str(message_id)) throw new RecordRequestError("message_id must be text", 400);
  if (!str(module) || !(MODULES as readonly string[]).includes(module)) throw new RecordRequestError("unknown module", 400);
  if (!str(action) || !(ASKING_ACTIONS as readonly string[]).includes(action)) throw new RecordRequestError("only create, update and submit ask", 400);
  if (!validRecord(record)) throw new RecordRequestError("record must be Pulsar's record with amounts as text", 400);
  await query(RECORD_REQUESTS_TABLE_SQL, []);
  const rows = (await query(
    `INSERT INTO sticks_record_requests (request_id, thread_id, message_id, module, action, record, bot_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [newId(), thread_id, message_id ?? null, module, action, JSON.stringify(record), str(stick_id) && stick_id ? stick_id : null],
  )) as Array<Record<string, unknown>>;
  return toRequest(rows[0]!);
}

/** What the Stick hears once its card is up. */
export const RECORD_CARD_TELL =
  "The card is in the chat now. Don't repeat it: end your turn with one short line. When the person allows it you are started again in this chat. If they write to you first, read the answer with get_record_answer.";

/** The chat an allow goes on in: the Stick that asked, and the run it asked in. */
export type RecordChat = { bot: string; space: string; thread: string; user: string; fromRun: string | null };
/** Starts a run in the chat and answers its id; undefined when nothing can start right now (the engine is moving or restarting). */
export type StartRecordRun = (chat: RecordChat, prompt: string) => Promise<string | undefined>;

const DOES: Record<string, string> = { create: "create", update: "change", submit: "submit" };
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 200);

/** What the Stick is started again with after an allow. */
export function allowedPrompt(r: Pick<RecordRequest, "requestId" | "action" | "record">): string {
  return (
    `The person pressed Allow on your card to ${DOES[r.action] ?? r.action} this record: ${oneLine(r.record.type)} "${oneLine(r.record.title)}" (${oneLine(r.record.id)}). ` +
    `Do it now, as the card showed it, then say in one short line what you did. If you already did it, don't do it again. The card is request ${r.requestId} in get_record_answer.`
  );
}

/** The Stick that asked and whose chat it is, from its newest run up to the card. A card without its Stick (from before bot_id): the chat's only Stick. */
async function recordChat(query: SqlQuery, requestId: string): Promise<RecordChat | undefined> {
  const rows = (await query(
    `SELECT r.id, r."botId" AS bot, r."spaceId" AS space, r."threadId" AS thread, r."userId" AS "user" FROM sticks_record_requests q
       JOIN runs r ON r."threadId" = q.thread_id AND r."createdAt" <= q.created_at AT TIME ZONE 'UTC'
         AND (r."botId" = q.bot_id OR (q.bot_id IS NULL AND NOT EXISTS (SELECT 1 FROM runs o WHERE o."threadId" = q.thread_id AND o."botId" <> r."botId")))
       JOIN bots b ON b.id = r."botId" AND b."archivedAt" IS NULL
     WHERE q.request_id = $1 ORDER BY r."createdAt" DESC LIMIT 1`,
    [requestId],
  )) as Array<{ id: string; bot: string; space: string; thread: string; user: string }>;
  const r = rows[0];
  return r && { bot: r.bot, space: r.space, thread: r.thread, user: r.user, fromRun: r.id };
}

/** Records the first answer only; `first` says whether this was it. A repeat answer returns the stored request unchanged. */
async function takeAnswer(query: SqlQuery, requestId: unknown, decision: unknown, by: string): Promise<{ request: RecordRequest; first: boolean }> {
  if (!str(requestId) || !requestId) throw new RecordRequestError("requestId is required", 400);
  if (decision !== "allow" && decision !== "decline") throw new RecordRequestError("decision must be allow or decline", 400);
  await query(RECORD_REQUESTS_TABLE_SQL, []);
  const taken = (await query(
    `UPDATE sticks_record_requests SET decision = $2, answered_by = $3, answered_at = now() WHERE request_id = $1 AND decision IS NULL RETURNING request_id`,
    [requestId, decision, by],
  )) as unknown[];
  return { request: await getRecordRequest(query, requestId), first: taken.length > 0 };
}

/**
 * Takes the person's answer and, on the first allow, starts the Stick again in that chat. When nothing can start right
 * now the answer is given back, so the card keeps its buttons and the person can press again.
 * Why fixed (Claude Duet, 2026-12-26, queue item 720): an allow was only written down. The Stick had ended its turn and
 * nothing told it, so the card said "Allowed" and the record was made only once the person wrote to it again.
 */
export async function answerAndGoOn(query: SqlQuery, start: StartRecordRun, requestId: unknown, decision: unknown, by: string): Promise<RecordRequest> {
  const { request, first } = await takeAnswer(query, requestId, decision, by);
  if (!first || request.decision !== "allow") return request;
  const chat = await recordChat(query, request.requestId);
  if (!chat) return request; // the Stick is gone
  const run = await start(chat, allowedPrompt(request)).catch(() => undefined);
  if (!run) {
    await query(`UPDATE sticks_record_requests SET decision = NULL, answered_by = NULL, answered_at = NULL WHERE request_id = $1 AND run_id IS NULL`, [request.requestId]);
    throw new RecordRequestError("Sticks can't start work right now. Try again in a few minutes.", 503);
  }
  await query(`UPDATE sticks_record_requests SET run_id = $2 WHERE request_id = $1`, [request.requestId, run]);
  return request;
}

/** The allowed cards of one Stick in one chat whose run was refused credits, oldest first: they are still to do. */
export async function allowedNotDone(query: SqlQuery, botId: string, threadId: string): Promise<RecordRequest[]> {
  await query(RECORD_REQUESTS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT q.* FROM sticks_record_requests q JOIN runs r ON r.id = q.run_id AND r."botId" = $1 AND r.status = 'failed' AND r.error = ANY($3::text[])
     WHERE q.thread_id = $2 AND q.decision = 'allow' ORDER BY q.answered_at`,
    [botId, threadId, [...CREDITS_REFUSED_ERRORS]],
  )) as Array<Record<string, unknown>>;
  return rows.map(toRequest);
}

/** Those cards go on in this run now. */
export async function allowedGoOn(query: SqlQuery, requests: RecordRequest[], runId: string): Promise<void> {
  for (const r of requests) await query(`UPDATE sticks_record_requests SET run_id = $2 WHERE request_id = $1`, [r.requestId, runId]);
}

export async function getRecordRequest(query: SqlQuery, requestId: string): Promise<RecordRequest> {
  await query(RECORD_REQUESTS_TABLE_SQL, []);
  const rows = (await query(`SELECT * FROM sticks_record_requests WHERE request_id = $1`, [requestId])) as Array<Record<string, unknown>>;
  if (!rows[0]) throw new RecordRequestError("no such request", 404);
  return toRequest(rows[0]);
}

/** Requests in a thread, oldest first, answered ones included so a reload shows the answer, not the buttons. */
export async function listRecordRequests(query: SqlQuery, threadId: string, since?: string): Promise<RecordRequest[]> {
  await query(RECORD_REQUESTS_TABLE_SQL, []);
  const rows = (await query(
    `SELECT * FROM sticks_record_requests WHERE thread_id = $1 AND ($2::timestamptz IS NULL OR created_at > $2::timestamptz OR answered_at > $2::timestamptz) ORDER BY created_at`,
    [threadId, since ?? null],
  )) as Array<Record<string, unknown>>;
  return rows.map(toRequest);
}

/** Built-in plugin: the Stick asks (POST) and later reads the answer (GET). Reading never asks for approval. */
export function recordConfirmPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Record confirm", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      "/internal/record-requests": {
        post: {
          operationId: "ask_to_confirm_record",
          summary: "Show the person the Pulsar record you are about to create, update or submit, and ask them to allow it. Pass the record exactly as Pulsar returned it; never calculate totals.",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["thread_id", "module", "action", "record"] } } } },
          responses: { "200": { description: "The request, with its requestId" } },
        },
      },
      "/internal/record-requests/{requestId}": {
        get: {
          operationId: "get_record_answer",
          summary: "Read whether the person allowed or declined. decision is null while they have not answered.",
          parameters: [{ name: "requestId", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "The request with its decision" } },
        },
      },
    },
  };
}
