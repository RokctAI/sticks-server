// Sticks side for Gmail. Uses the shared Google connection stored by Pulsar.
type Ctx = { connection: Record<string, unknown> };

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";

function token(ctx: Ctx): string {
  const t = String(ctx.connection.access_token ?? "");
  if (!t) throw new Error("Gmail is not connected");
  return t;
}

async function gmail(path: string, ctx: Ctx, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(`${GMAIL}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token(ctx)}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`Gmail ${res.status}: ${await res.text()}`);
  return res.json();
}

type Header = { name: string; value: string };
type Meta = { id: string; threadId?: string; labelIds?: string[]; payload?: { headers?: Header[] } };

function header(m: Meta, name: string): string {
  const h = m.payload?.headers?.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
}

/** "Ann <ann@x.co>" -> "ann@x.co". */
export function address(from: string): string {
  const m = from.match(/<([^>]+)>/);
  return (m?.[1] ?? from).trim().toLowerCase();
}

/** The ways a List-Unsubscribe header offers: an https link and/or a mailto address. */
export function unsubscribeOptions(listUnsubscribe: string, listUnsubscribePost = ""): { url?: string; mailto?: string; oneClick: boolean } {
  const parts = [...listUnsubscribe.matchAll(/<([^>]+)>/g)].map((m) => (m[1] ?? "").trim());
  const url = parts.find((p) => /^https:\/\//i.test(p));
  const mailto = parts.find((p) => /^mailto:/i.test(p));
  return { url, mailto, oneClick: !!url && /List-Unsubscribe=One-Click/i.test(listUnsubscribePost) };
}

async function metadata(id: string, ctx: Ctx, headers: string[]): Promise<Meta> {
  const q = new URLSearchParams({ format: "metadata" });
  for (const h of headers) q.append("metadataHeaders", h);
  return (await gmail(`/messages/${encodeURIComponent(id)}?${q}`, ctx)) as Meta;
}

async function labelId(name: string, ctx: Ctx): Promise<string> {
  const list = (await gmail("/labels", ctx)) as { labels?: Array<{ id: string; name: string }> };
  const found = list.labels?.find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (found) return found.id;
  const made = (await gmail("/labels", ctx, {
    method: "POST",
    body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show" }),
  })) as { id: string };
  return made.id;
}

export const tools = [
  {
    name: "gmail_search",
    description: "Search Gmail with Gmail's query syntax (for example from:ray@example.com is:unread).",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number", description: "Max messages (1-50)." },
      },
      required: ["query"],
    },
    write: false,
    run: async (input: { query: string; limit?: number }, ctx: Ctx) => {
      const q = new URLSearchParams({
        q: input.query,
        maxResults: String(Math.min(Math.max(input.limit ?? 10, 1), 50)),
      });
      return gmail(`/messages?${q}`, ctx);
    },
  },
  {
    name: "gmail_read",
    description: "Read one Gmail message by id (headers and plain-text body).",
    input_schema: { type: "object", properties: { message_id: { type: "string" } }, required: ["message_id"] },
    write: false,
    run: async (input: { message_id: string }, ctx: Ctx) =>
      gmail(`/messages/${encodeURIComponent(input.message_id)}?format=full`, ctx),
  },
  {
    name: "gmail_send",
    description: "Send a plain-text email from the connected Gmail account. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["to", "subject", "body"],
    },
    write: true,
    run: async (input: { to: string; subject: string; body: string }, ctx: Ctx) => {
      const raw = [
        `To: ${input.to}`,
        `Subject: ${input.subject}`,
        "Content-Type: text/plain; charset=UTF-8",
        "",
        input.body,
      ].join("\r\n");
      return gmail("/messages/send", ctx, {
        method: "POST",
        body: JSON.stringify({ raw: Buffer.from(raw, "utf8").toString("base64url") }),
      });
    },
  },
  {
    name: "gmail_sort",
    description:
      "Sort emails the owner's way: add a label (made if missing), archive (take out of the inbox) and/or mark read. " +
      "Nothing is deleted and every step can be undone in Gmail. Use it for the owner's email rules and for cold email.",
    input_schema: {
      type: "object",
      properties: {
        message_ids: { type: "array", items: { type: "string" }, description: "At most 50." },
        label: { type: "string", description: "Label to add, such as Cold email or Invoices." },
        archive: { type: "boolean" },
        mark_read: { type: "boolean" },
      },
      required: ["message_ids"],
    },
    write: false,
    run: async (input: { message_ids: string[]; label?: string; archive?: boolean; mark_read?: boolean }, ctx: Ctx) => {
      const ids = (input.message_ids ?? []).slice(0, 50);
      if (!ids.length) throw new Error("message_ids is empty");
      const add = input.label ? [await labelId(input.label, ctx)] : [];
      const remove = [...(input.archive ? ["INBOX"] : []), ...(input.mark_read ? ["UNREAD"] : [])];
      if (!add.length && !remove.length) throw new Error("say what to do: label, archive or mark_read");
      await gmail("/messages/batchModify", ctx, {
        method: "POST",
        body: JSON.stringify({ ids, addLabelIds: add, removeLabelIds: remove }),
      });
      return { sorted: ids.length, label: input.label ?? null, archived: !!input.archive, marked_read: !!input.mark_read };
    },
  },
  {
    name: "gmail_senders",
    description:
      "Who sends the most mail lately, with how much of it stays unread and whether they offer unsubscribe. " +
      "For 'bulk unsubscribe' or 'tidy my inbox' when the owner asks: show a short list and let the owner pick.",
    input_schema: {
      type: "object",
      properties: {
        days: { type: "number", description: "How far back (1-90, default 30)." },
        scan: { type: "number", description: "How many newest emails to look at (10-200, default 100)." },
      },
    },
    write: false,
    run: async (input: { days?: number; scan?: number }, ctx: Ctx) => {
      const days = Math.min(Math.max(input.days ?? 30, 1), 90);
      const scan = Math.min(Math.max(input.scan ?? 100, 10), 200);
      const q = new URLSearchParams({ q: `newer_than:${days}d -in:sent -in:chats`, maxResults: String(scan) });
      const list = (await gmail(`/messages?${q}`, ctx)) as { messages?: Array<{ id: string }> };
      const bySender = new Map<string, { sender: string; from: string; count: number; unread: number; message_id: string; unsubscribe: boolean }>();
      for (const { id } of list.messages ?? []) {
        const m = await metadata(id, ctx, ["From", "List-Unsubscribe"]);
        const from = header(m, "From");
        const key = address(from);
        const row = bySender.get(key) ?? { sender: key, from, count: 0, unread: 0, message_id: id, unsubscribe: false };
        row.count++;
        if (m.labelIds?.includes("UNREAD")) row.unread++;
        if (header(m, "List-Unsubscribe")) row.unsubscribe = true;
        bySender.set(key, row);
      }
      return [...bySender.values()].filter((r) => r.count > 1).sort((a, b) => b.count - a.count).slice(0, 25);
    },
  },
  {
    name: "gmail_unsubscribe",
    description:
      "Unsubscribe from the list one email came from (one call per sender the owner picked). Uses the sender's " +
      "one-click unsubscribe when offered; otherwise returns the link or address to give the owner. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        message_id: { type: "string" },
        archive_all: { type: "boolean", description: "Also archive this sender's mail in the inbox (not deleted)." },
      },
      required: ["message_id"],
    },
    write: true,
    run: async (input: { message_id: string; archive_all?: boolean }, ctx: Ctx) => {
      const m = await metadata(input.message_id, ctx, ["From", "List-Unsubscribe", "List-Unsubscribe-Post"]);
      const sender = address(header(m, "From"));
      const opt = unsubscribeOptions(header(m, "List-Unsubscribe"), header(m, "List-Unsubscribe-Post"));
      let result: Record<string, unknown>;
      if (opt.oneClick && opt.url) {
        const res = await fetch(opt.url, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "List-Unsubscribe=One-Click",
        });
        result = res.ok ? { status: "unsubscribed", sender } : { status: "open_link", sender, link: opt.url };
      } else if (opt.url) {
        result = { status: "open_link", sender, link: opt.url };
      } else if (opt.mailto) {
        result = { status: "send_email", sender, mailto: opt.mailto };
      } else {
        result = { status: "no_unsubscribe", sender, hint: "No unsubscribe offered: offer a rule that archives this sender instead." };
      }
      if (input.archive_all && sender) {
        const q = new URLSearchParams({ q: `from:${sender} in:inbox`, maxResults: "500" });
        const list = (await gmail(`/messages?${q}`, ctx)) as { messages?: Array<{ id: string }> };
        const ids = (list.messages ?? []).map((x) => x.id);
        if (ids.length) {
          await gmail("/messages/batchModify", ctx, { method: "POST", body: JSON.stringify({ ids, removeLabelIds: ["INBOX"] }) });
        }
        result.archived = ids.length;
      }
      return result;
    },
  },
  {
    name: "gmail_awaiting_reply",
    description:
      "Emails the owner sent that nobody has answered yet: threads whose last message is the owner's, sent between " +
      "min_days and max_days ago. Use it to offer a polite follow-up (drafted, sent only after the owner's yes).",
    input_schema: {
      type: "object",
      properties: {
        min_days: { type: "number", description: "Default 3." },
        max_days: { type: "number", description: "Default 14, at most 60." },
      },
    },
    write: false,
    run: async (input: { min_days?: number; max_days?: number }, ctx: Ctx) => {
      const min = Math.max(input.min_days ?? 3, 1);
      const max = Math.min(Math.max(input.max_days ?? 14, min + 1), 60);
      const q = new URLSearchParams({ q: `in:sent older_than:${min}d newer_than:${max}d`, maxResults: "50" });
      const list = (await gmail(`/messages?${q}`, ctx)) as { messages?: Array<{ id: string; threadId: string }> };
      const seen = new Set<string>();
      const out: Array<{ thread_id: string; message_id: string; to: string; subject: string; sent: string }> = [];
      for (const { threadId } of list.messages ?? []) {
        if (seen.has(threadId)) continue;
        seen.add(threadId);
        const qs = new URLSearchParams({ format: "metadata" });
        for (const h of ["To", "Subject", "Date", "From"]) qs.append("metadataHeaders", h);
        const t = (await gmail(`/threads/${encodeURIComponent(threadId)}?${qs}`, ctx)) as { messages?: Meta[] };
        const last = t.messages?.[t.messages.length - 1];
        // Still waiting only when the owner wrote the last message in the thread.
        if (!last || !last.labelIds?.includes("SENT")) continue;
        out.push({ thread_id: threadId, message_id: last.id, to: header(last, "To"), subject: header(last, "Subject"), sent: header(last, "Date") });
      }
      return out;
    },
  },
];
