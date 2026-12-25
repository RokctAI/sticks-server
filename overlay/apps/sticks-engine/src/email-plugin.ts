// Email plugin (Ray 11-28: "not all have gmail"; agent#746). Any mailbox over IMAP + SMTP, our own code, no
// Composio. The mailbox lives in Pulsar (core Pulsar api.connectors.email.*, shared by every module): the person connects it on their own screen, the
// password stays in Pulsar's password store and never reaches the engine or a Stick.
// A Stick reaches it only through this plugin, as its own Pulsar account, with the person who asked in
// X-Requested-By: Pulsar uses that person's mailbox, and refuses a call nobody asked for. The engine's own look for the
// emails Sticks wait for goes to Pulsar by itself (mail-tracking.ts, api.connectors.email.incoming), never through here.
// open_file fetches a file attached to an email for the engine, which opens it (open-file.ts): the Stick gets what it says.
// search and read are GET (run free); send is POST, a write, so the owner taps Approve or Decline first.
import { draftFromOpenApi } from "./plugin-builder.js";
import type { DraftRepository } from "./plugin-draft-store.js";
import { cleanOutgoing } from "./swear-filter.js";
import type { AttachedFile, OpenedFile } from "./open-file.js";
import { asksToUnsubscribe } from "./plugins/gmail.js";

export const EMAIL_PLUGIN_NAME = "email";
export const EMAIL_OPS = ["search", "read", "open_file", "send", "folders", "senders", "unsubscribe", "unsubscribed", "undo_unsubscribe", "move"] as const;

export function emailPluginDocument(engineUrl: string): unknown {
  const q = (name: string, type: string, description: string, required = false) => ({ name, in: "query", required, schema: { type }, description });
  // Not sent on: the runtime takes these emails' text out of the chat (patch 0104).
  const notNeeded = q("not_needed", "array", "Uids of emails read before that are not needed any more");
  return {
    openapi: "3.0.3",
    info: {
      title: "Email (built-in plugin)",
      version: "1.0.0",
      description: "The asking person's own mailbox (any provider, IMAP + SMTP). Read only when asked; sending always asks for approval. The password is never visible.",
    },
    servers: [{ url: engineUrl }],
    paths: {
      "/internal/email/search": {
        get: {
          operationId: "email_search",
          summary: "Find recent emails (headers only), newest first",
          parameters: [q("query", "string", "Words to look for"), q("folder", "string", "Folder, default INBOX"), q("limit", "integer", "At most 25"), q("unread_only", "integer", "1 for unread only"), notNeeded],
          responses: { "200": { description: "Matching emails" } },
        },
      },
      "/internal/email/read": {
        get: {
          operationId: "email_read",
          summary: "Read one email by uid (stays unread)",
          parameters: [
            q("uid", "string", "From email_search", true),
            q("folder", "string", "Folder, default INBOX"),
            q("with_quoted", "boolean", "Also the earlier emails quoted below a reply"),
            q("start", "integer", "For a long email: the character to read on from"),
            notNeeded,
          ],
          responses: { "200": { description: "The email" } },
        },
      },
      "/internal/email/open_file": {
        get: {
          operationId: "email_open_file",
          summary: "Open a file attached to an email (PDF, Word, Excel, text or picture) and read what it says",
          parameters: [
            q("uid", "string", "From email_search", true),
            q("filename", "string", "The attachment's name, as email_read gave it", true),
            q("folder", "string", "Folder, default INBOX"),
            q("which_one", "integer", "Which one, when several have that name"),
            q("start", "integer", "For a long file: the character to read on from"),
            q("page", "integer", "Show this page of a PDF as a picture"),
          ],
          responses: { "200": { description: "What the file says" } },
        },
      },
      "/internal/email/folders": {
        get: {
          operationId: "email_folders",
          summary: "List the mailbox folders (find Sent and Archive)",
          responses: { "200": { description: "Folders" } },
        },
      },
      "/internal/email/senders": {
        get: {
          operationId: "email_senders",
          summary:
            "Skill 'bulk unsubscribe' and 'tidy my inbox', only when the person asks: who sends the most of the newest emails, with each sender's uids and unsubscribe option. Show the person a short list and let them pick; never act on all by yourself.",
          parameters: [q("folder", "string", "Folder, default INBOX"), q("limit", "integer", "How many newest emails to scan, at most 200")],
          responses: { "200": { description: "Senders, most first" } },
        },
      },
      "/internal/email/unsubscribe": {
        post: {
          operationId: "email_unsubscribe",
          summary:
            "Skill 'bulk unsubscribe', ONLY when the person explicitly asked to unsubscribe (never for 'organise', 'clean up' or 'sort'): unsubscribe from the list one email (uid) came from. Pass owner_words, the person's own message quoted exactly. One call per sender the person picked; each asks for approval. If the reply is open_link, give the person the link.",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", required: ["uid", "owner_words"], properties: { uid: { type: "string" }, folder: { type: "string" }, owner_words: { type: "string", description: "The person's own message asking to unsubscribe, quoted exactly" } } } } },
          },
          responses: { "200": { description: "Unsubscribed, or a link to open" } },
        },
      },
      "/internal/email/unsubscribed": {
        get: {
          operationId: "email_unsubscribed",
          summary: "The undo list: every sender the person was unsubscribed from, with how and when. Show it when they ask.",
          responses: { "200": { description: "Unsubscribed senders" } },
        },
      },
      "/internal/email/undo_unsubscribe": {
        post: {
          operationId: "email_undo_unsubscribe",
          summary:
            "Take a sender off the undo list. Then tell the person to sign up again on the sender's site, and offer to move that sender's mail back from Archive with email_move.",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", required: ["sender"], properties: { sender: { type: "string" } } } } },
          },
          responses: { "200": { description: "Taken off the list" } },
        },
      },
      "/internal/email/move": {
        post: {
          operationId: "email_move",
          summary:
            "Skill 'tidy my inbox': move the emails the person agreed to (uids from email_senders or email_search) into a folder such as Archive, in one call. Nothing is deleted.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { type: "object", required: ["uids", "to_folder"], properties: { uids: { type: "array", items: { type: "string" } }, to_folder: { type: "string" }, folder: { type: "string" } } },
              },
            },
          },
          responses: { "200": { description: "Moved" } },
        },
      },
      "/internal/email/send": {
        post: {
          operationId: "email_send",
          summary:
            "Send an email from the person's mailbox. Skill 'draft a reply in my style': first read a few of the person's own emails in the Sent folder (email_folders, email_search, email_read) and write the reply in the same tone, length and sign-off; show the draft, then send (asks for approval).",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["to", "subject", "body"],
                  properties: {
                    to: { type: "string" },
                    subject: { type: "string" },
                    body: { type: "string" },
                    cc: { type: "string" },
                    in_reply_to: { type: "string", description: "message_id of the email being answered" },
                    attachments: {
                      type: "array",
                      items: { type: "string" },
                      description: "Files on your computer to attach (a quote, an invoice, a tender bid pack): their paths, at most 10 files and 20 MB in all",
                    },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Sent" } },
        },
      },
    },
  };
}

/**
 * Seeds the plugin as a draft; an admin switches it on. When the stored copy is missing operations this version
 * adds (the skills of 11-28), it is refreshed and keeps its status, so an approved plugin stays approved.
 */
export async function seedEmailPlugin(repo: DraftRepository, engineUrl: string): Promise<boolean> {
  const fresh = draftFromOpenApi(EMAIL_PLUGIN_NAME, emailPluginDocument(engineUrl));
  const stored = await repo.get(EMAIL_PLUGIN_NAME);
  if (stored && stored.operations.length >= fresh.operations.length) return false;
  await repo.put(stored ? { ...fresh, status: stored.status } : fresh);
  return true;
}

const ALLOWED: Record<(typeof EMAIL_OPS)[number], { method: "GET" | "POST"; fields: readonly string[] }> = {
  search: { method: "GET", fields: ["query", "folder", "limit", "unread_only"] },
  read: { method: "GET", fields: ["uid", "folder", "with_quoted", "start"] },
  open_file: { method: "GET", fields: ["uid", "folder", "filename", "which_one"] },
  send: { method: "POST", fields: ["to", "subject", "body", "cc", "in_reply_to", "attachments"] },
  folders: { method: "GET", fields: [] },
  senders: { method: "GET", fields: ["folder", "limit"] },
  unsubscribe: { method: "POST", fields: ["uid", "owner_words", "folder"] },
  unsubscribed: { method: "GET", fields: [] },
  undo_unsubscribe: { method: "POST", fields: ["sender"] },
  move: { method: "POST", fields: ["uids", "to_folder", "folder"] },
};

export class EmailProxyError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 405) {
    super(message);
  }
}

/** Maps one plugin call to the single Pulsar gateway call (one API, with cmd). Only the known fields pass. */
export function emailGatewayRequest(op: string, method: string, q: URLSearchParams, body: Record<string, unknown>): { cmd: string; payload: Record<string, unknown> } {
  const spec = (ALLOWED as Record<string, (typeof ALLOWED)["search"]>)[op];
  if (!spec) throw new EmailProxyError("unknown operation", 404);
  if (method !== spec.method) throw new EmailProxyError(`${op} takes ${spec.method}`, 405);
  // Hard rule (Ray 2026-12-11): a general ask to organise mail never unsubscribes; only the owner's own words can.
  if (op === "unsubscribe" && !asksToUnsubscribe(String(body.owner_words ?? ""))) {
    throw new EmailProxyError("The person did not ask to unsubscribe. Organising mail never unsubscribes: move it instead, or ask them.", 400);
  }
  const payload: Record<string, unknown> = {};
  for (const f of spec.fields) {
    const v = spec.method === "GET" ? q.get(f) : body[f];
    if (v !== null && v !== undefined && v !== "") payload[f] = v;
  }
  // A sent email is the Stick's words to a customer: swear words are stripped (swear-filter.ts).
  if (op === "send") {
    cleanOutgoing(payload, ["subject", "body"]);
    if (payload.attachments !== undefined) payload.attachments = attachmentPaths(payload.attachments);
  }
  return { cmd: `api.connectors.email.${op}`, payload };
}

export const GATEWAY_PATH = "/api/v1/method/rokct.platform.api";

// Attachments (Ray 2026-12-07: quotes, invoices and tender bid packs need them; their absence was a bug). The Stick
// names files on its own computer; the engine reads them there and passes the bytes to Pulsar, which attaches them.
// The owner sees the file names on the Approve card before anything is sent.
export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Checks the paths the Stick gave: a list of plain paths, at most 10, none climbing out with "..". */
export function attachmentPaths(v: unknown): string[] {
  const list = typeof v === "string" ? [v] : v;
  if (!Array.isArray(list) || !list.every((x) => typeof x === "string" && x.trim() !== "")) {
    throw new EmailProxyError("attachments must be a list of file paths", 400);
  }
  if (list.length > MAX_ATTACHMENTS) throw new EmailProxyError(`at most ${MAX_ATTACHMENTS} attachments`, 400);
  for (const p of list) if (p.split(/[\\/]/).includes("..")) throw new EmailProxyError(`not a file on your computer: ${p}`, 400);
  return list.map((p) => p.trim());
}

export type EmailAttachment = { name: string; data: string };

/** Reads each file through `read` (the Stick's computer) and returns names with base64 bytes, 20 MB in all. */
export async function loadAttachments(paths: string[], read: (path: string) => Promise<Uint8Array>): Promise<EmailAttachment[]> {
  const out: EmailAttachment[] = [];
  let total = 0;
  for (const path of paths) {
    let bytes: Uint8Array;
    try {
      bytes = await read(path);
    } catch {
      throw new EmailProxyError(`could not read ${path} on your computer`, 400);
    }
    total += bytes.byteLength;
    if (total > MAX_ATTACHMENT_BYTES) throw new EmailProxyError("attachments are over 20 MB in all", 400);
    out.push({ name: path.split(/[\\/]/).pop() || "file", data: Buffer.from(bytes).toString("base64") });
  }
  return out;
}

/** What the Stick gets for a file attached to an email: what it says, or Pulsar's own line when there is no such file. */
export async function openedEmailFile(answer: string, q: URLSearchParams, open: (file: AttachedFile) => Promise<OpenedFile>): Promise<unknown> {
  let got: Record<string, unknown> | undefined;
  try {
    const body = JSON.parse(answer) as Record<string, unknown>;
    got = (body.message && typeof body.message === "object" ? body.message : body) as Record<string, unknown>;
  } catch {
    // Not JSON: nothing of it is passed on, it may hold the file.
  }
  if (got?.status !== "ok" || typeof got.data !== "string") {
    const { status, message, attachments } = got ?? {};
    return { status: status === "ok" || !status ? "error" : status, message: typeof message === "string" ? message : "The mailbox did not answer. Please try again.", ...(attachments ? { attachments } : {}) };
  }
  return open({ name: String(got.name ?? ""), data: Buffer.from(got.data, "base64"), start: q.get("start") ?? undefined, page: q.get("page") ?? undefined });
}
