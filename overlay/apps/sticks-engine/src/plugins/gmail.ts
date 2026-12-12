// Sticks side for Gmail. Uses the shared Google connection stored by Pulsar.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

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

/** A header value is one line: a line break in it would start a header of its own (a hidden Bcc, say). */
function oneLine(field: string, value: string): string {
  if (/[\r\n]/.test(value)) throw new Error(`${field} must be on one line`);
  return value;
}

type Resolver = (host: string) => Promise<string[]>;
let resolveHost: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Test seam: the address lookup used to check unsubscribe links. */
export function setHostResolver(resolver: Resolver): void {
  resolveHost = resolver;
}

/** True for a globally routable address; private, loopback, link-local, shared, multicast and reserved ranges are not. */
export function isPublicIp(ip: string): boolean {
  const v4 = isIP(ip) === 4 ? ip.split(".").map(Number) : null;
  if (v4) {
    const [a, b] = v4 as [number, number];
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v.startsWith("::ffff:")) return isPublicIp(v.slice(7));
    return !(v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith("ff"));
  }
  return false;
}

/** An unsubscribe link comes from the email itself, so only public https hosts on the default port are called. */
export async function assertPublicHttps(raw: string): Promise<void> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("the unsubscribe link is not a valid URL");
  }
  if (u.protocol !== "https:") throw new Error("the unsubscribe link must be https");
  if (u.username || u.password) throw new Error("the unsubscribe link must not carry credentials");
  if (u.port && u.port !== "443") throw new Error("the unsubscribe link must use the default https port");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) === 0 && (!host.includes(".") || /\.(localhost|local|internal|lan)$/i.test(host))) {
    throw new Error("the unsubscribe link points at a private host");
  }
  const addresses = isIP(host) ? [host] : await resolveHost(host);
  if (!addresses.length || !addresses.every(isPublicIp)) {
    throw new Error("the unsubscribe link points at a private or unknown address");
  }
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

type SendAs = { email: string; name: string; default: boolean };

/** The account's own address and its verified "Send mail as" aliases (users.settings.sendAs.list). */
async function sendAsAddresses(ctx: Ctx): Promise<SendAs[]> {
  const res = (await gmail("/settings/sendAs", ctx)) as {
    sendAs?: Array<{ sendAsEmail: string; displayName?: string; isDefault?: boolean; isPrimary?: boolean; verificationStatus?: string }>;
  };
  return (res.sendAs ?? [])
    .filter((a) => a.isPrimary || a.verificationStatus === "accepted")
    .map((a) => ({ email: a.sendAsEmail.toLowerCase(), name: a.displayName ?? "", default: !!a.isDefault }));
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

/**
 * Hard rule (Ray 2026-12-11, after another assistant unsubscribed him when he only asked it to organise his mail):
 * unsubscribing happens only when the owner's own words ask for it. A general ask ("organise", "clean up", "sort",
 * "tidy") never unsubscribes. The Stick passes the owner's words; the tool checks them, and each sender is still
 * its own approval card.
 */
export function asksToUnsubscribe(ownerWords: string): boolean {
  return /\bunsubscrib|\bopt[ -]?out\b|\bstop (getting|receiving|sending)\b|\btake me off\b|\bremove me from\b/i.test(ownerWords ?? "");
}

/** Every unsubscribe is kept under this label, with sender and date, so the owner can see and undo it. */
export const UNSUBSCRIBED_LABEL = "Unsubscribed by Stick";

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
    name: "gmail_send_as",
    description:
      "The addresses this Gmail account may send from (its own and verified 'Send mail as' addresses, such as a " +
      "company address). Check before sending from a business address; ask the owner when it is unclear which to use.",
    input_schema: { type: "object", properties: {} },
    write: false,
    run: async (_input: Record<string, never>, ctx: Ctx) => sendAsAddresses(ctx),
  },
  {
    name: "gmail_send",
    description:
      "Send a plain-text email from the connected Gmail account. Needs owner approval. Pass from to send as one of the " +
      "addresses gmail_send_as lists (for example the business address); the approval card shows it.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
        from: { type: "string", description: "One of gmail_send_as's addresses. Left out: the account's default." },
      },
      required: ["to", "subject", "body"],
    },
    write: true,
    run: async (input: { to: string; subject: string; body: string; from?: string }, ctx: Ctx) => {
      const headers = [
        `To: ${oneLine("To", input.to)}`,
        `Subject: ${oneLine("Subject", input.subject)}`,
        "Content-Type: text/plain; charset=UTF-8",
      ];
      if (input.from) {
        const wanted = address(input.from);
        const match = (await sendAsAddresses(ctx)).find((a) => a.email === wanted);
        if (!match) throw new Error(`${wanted} is not a verified send-as address of this Gmail account`);
        const name = match.name ? oneLine("From name", match.name).replace(/"/g, "") : "";
        headers.unshift(`From: ${name ? `"${name}" <${match.email}>` : match.email}`);
      }
      const raw = [...headers, "", input.body].join("\r\n");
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
    write: true,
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
      "Unsubscribe from the list one email came from, ONLY when the owner explicitly asked to unsubscribe (never for " +
      "'organise', 'clean up' or 'sort'). One call per sender the owner picked; each needs the owner's approval. " +
      "Uses one-click unsubscribe when offered, otherwise returns the link or address. Kept on the undo list.",
    input_schema: {
      type: "object",
      properties: {
        message_id: { type: "string" },
        owner_words: { type: "string", description: "The owner's own message asking to unsubscribe, quoted exactly." },
        archive_all: { type: "boolean", description: "Also archive this sender's mail in the inbox (not deleted)." },
      },
      required: ["message_id", "owner_words"],
    },
    write: true,
    run: async (input: { message_id: string; owner_words: string; archive_all?: boolean }, ctx: Ctx) => {
      if (!asksToUnsubscribe(input.owner_words)) {
        throw new Error(
          "The owner did not ask to unsubscribe. Organising or cleaning up mail never unsubscribes: sort or archive " +
            "instead, or ask the owner whether to unsubscribe from this sender.",
        );
      }
      const m = await metadata(input.message_id, ctx, ["From", "List-Unsubscribe", "List-Unsubscribe-Post"]);
      const sender = address(header(m, "From"));
      const opt = unsubscribeOptions(header(m, "List-Unsubscribe"), header(m, "List-Unsubscribe-Post"));
      let result: Record<string, unknown>;
      if (opt.oneClick && opt.url) {
        await assertPublicHttps(opt.url);
        const res = await fetch(opt.url, {
          method: "POST",
          redirect: "manual",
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
      if (result.status === "unsubscribed") {
        // The undo list: the sender's email carries the label, so Gmail shows who and when.
        await gmail("/messages/batchModify", ctx, {
          method: "POST",
          body: JSON.stringify({ ids: [input.message_id], addLabelIds: [await labelId(UNSUBSCRIBED_LABEL, ctx)] }),
        });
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
  {
    name: "gmail_unsubscribed",
    description: "The undo list: every sender a Stick unsubscribed the owner from, with the date. Show it when the owner asks.",
    input_schema: { type: "object", properties: {} },
    write: false,
    run: async (_input: Record<string, never>, ctx: Ctx) => {
      const q = new URLSearchParams({ q: `label:"${UNSUBSCRIBED_LABEL}"`, maxResults: "100" });
      const list = (await gmail(`/messages?${q}`, ctx)) as { messages?: Array<{ id: string }> };
      const out: Array<{ message_id: string; sender: string; date: string }> = [];
      for (const { id } of list.messages ?? []) {
        const m = await metadata(id, ctx, ["From", "Date"]);
        out.push({ message_id: id, sender: address(header(m, "From")), date: header(m, "Date") });
      }
      return out;
    },
  },
  {
    name: "gmail_undo_unsubscribe",
    description:
      "Undo an unsubscribe from the undo list: brings that sender's archived mail back to the inbox and takes it off " +
      "the list. Tell the owner to sign up again on the sender's site; a list can't be re-joined from Gmail.",
    input_schema: { type: "object", properties: { message_id: { type: "string" } }, required: ["message_id"] },
    write: true,
    run: async (input: { message_id: string }, ctx: Ctx) => {
      const m = await metadata(input.message_id, ctx, ["From"]);
      const sender = address(header(m, "From"));
      const label = await labelId(UNSUBSCRIBED_LABEL, ctx);
      const q = new URLSearchParams({ q: `from:${sender} -in:inbox -in:trash -in:spam`, maxResults: "500" });
      const list = (await gmail(`/messages?${q}`, ctx)) as { messages?: Array<{ id: string }> };
      const ids = [...new Set([input.message_id, ...(list.messages ?? []).map((x) => x.id)])];
      await gmail("/messages/batchModify", ctx, {
        method: "POST",
        body: JSON.stringify({ ids, addLabelIds: ["INBOX"], removeLabelIds: [label] }),
      });
      return { sender, restored: ids.length, resubscribe: "Sign up again on the sender's site to get their mail again." };
    },
  },
];
