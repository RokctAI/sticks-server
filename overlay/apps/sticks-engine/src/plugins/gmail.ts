// Sticks side for Gmail. Uses the shared Google connection stored by Pulsar.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

type Ctx = {
  connection: Record<string, unknown>;
  /** The engine opens a file that came with an email (sticks-server open-file.ts): the Stick gets what it says, never its bytes. */
  openFile?: (file: { name: string; data: Uint8Array; start?: unknown; page?: unknown }) => Promise<unknown>;
};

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
type Part = { mimeType?: string; filename?: string; headers?: Header[]; body?: { data?: string; size?: number; attachmentId?: string }; parts?: Part[] };
type Meta = { id: string; threadId?: string; labelIds?: string[]; internalDate?: string; payload?: Part };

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

/** Runs over a list a few at a time: Gmail refuses a person's fiftieth call in the same moment. */
async function inTurns<A, B>(list: readonly A[], fn: (x: A) => Promise<B>, atOnce = 10): Promise<B[]> {
  const out: B[] = [];
  for (let i = 0; i < list.length; i += atOnce) out.push(...(await Promise.all(list.slice(i, i + atOnce).map(fn))));
  return out;
}

// ---- an email as plain text ----------------------------------------------------------------------------------------
// A Stick pays for every character it reads. Gmail's own answer for one email is the whole of it as coded parts, mostly
// letters no one can read. So a Stick gets the words, who wrote them and what is attached, and no more.

/** The most text of one email a Stick gets at once; `start` reads on. The engine cuts any tool's answer at 12,000. */
export const BODY_CHARS = 10_000;

function decoded(part: Part): string {
  const bytes = Buffer.from(part.body?.data ?? "", "base64url");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    const type = part.headers?.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
    try {
      return new TextDecoder(/charset="?([^";\s]+)/i.exec(type)?.[1] ?? "latin1").decode(bytes);
    } catch {
      return bytes.toString("latin1");
    }
  }
}

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', ndash: "-", mdash: "-", hellip: "...", euro: "€", pound: "£" };

const HIDING =
  /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(\.0+)?(?![.\d])|font-size\s*:\s*0(\.0+)?(px|pt|em|rem|%)?(?![.\d])|(?<![-\w])color\s*:\s*(#fff(fff)?\b|white\b|rgba?\(\s*255\s*,\s*255\s*,\s*255)|max-height\s*:\s*0(?![.\d])|transparent/i;
const hides = (tag: string): boolean =>
  HIDING.test(/\sstyle\s*=\s*("[^"]*"|'[^']*')/i.exec(tag)?.[1] ?? "") || /\shidden(?=[\s=>/])/i.test(tag) || /\saria-hidden\s*=\s*["']?true/i.test(tag);

/**
 * An HTML email without what a person who opens it never sees. The engine does the same for HTML it gets (sticks-server
 * patch 0010); here the HTML becomes plain words, so it has to go first.
 */
export function seenHtml(html: string): string {
  const open = /<([a-z][\w-]*)\b[^>]*>/gi;
  let out = "";
  let last = 0;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    if (!hides(m[0])) continue;
    out += html.slice(last, m.index);
    last = open.lastIndex;
    if (/^(br|hr|img|input|meta|link|area|base|col|embed|source|track|wbr)$/i.test(m[1]!) || m[0].endsWith("/>")) continue;
    const same = new RegExp(`<(/?)${m[1]}\\b[^>]*>`, "gi");
    same.lastIndex = last;
    last = html.length;
    let depth = 1;
    for (let s = same.exec(html); s; s = same.exec(html)) {
      depth += s[1] ? -1 : s[0].endsWith("/>") ? 0 : 1;
      if (depth > 0) continue;
      last = same.lastIndex;
      break;
    }
    open.lastIndex = last;
  }
  return out + html.slice(last);
}

/** The words of an HTML email. A link keeps its address unless that is the long kind that only counts clicks. */
export function htmlText(html: string): string {
  const point = (n: number) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");
  const code = html
    .replace(/<!--[\s\S]*?(-->|$)/g, "")
    .replace(/<(style|script|head|title|iframe|object|noscript|template|svg)\b[\s\S]*?(<\/\1\s*>|$)/gi, "");
  return seenHtml(code)
    .replace(/<a\b[^>]*\bhref\s*=\s*["'](https?:[^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_, url: string, words: string) =>
      url.length > 150 || words.includes(url) ? words : `${words} (${url})`)
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/table)\b[^>]*>/gi, "\n")
    .replace(/<\/t[dh]\s*>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => point(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n: string) => point(Number(n)))
    .replace(/&([a-z]+);/gi, (all, name: string) => ENTITIES[name.toLowerCase()] ?? all);
}

/** Runs of blanks and empty lines, and the unseen characters newsletters fill up with, only cost. */
const tidy = (text: string): string =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u00ad\u034f\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

function* walk(part: Part | undefined): Generator<Part> {
  if (!part) return;
  yield part;
  for (const p of part.parts ?? []) yield* walk(p);
}

/** The email's text: its plain part, or its HTML part as words when there is no plain one. */
export function bodyText(payload: Part | undefined): string {
  const parts = [...walk(payload)].filter((p) => !p.filename && p.body?.data);
  const all = (type: string) => tidy(parts.filter((p) => p.mimeType === type).map(decoded).join("\n"));
  return all("text/plain") || tidy(htmlText(parts.filter((p) => p.mimeType === "text/html").map(decoded).join("\n")));
}

/**
 * The new words of a reply, without the earlier emails it quotes below them. Everything stays when somebody wrote
 * between or under the quoted lines, or when there are no words above them.
 */
export function withoutQuoted(text: string): string {
  const at = /\n(On [^\n]{5,200}(\n[^\n]{0,100})? wrote:|-{2,} ?Original Message ?-{2,}|_{10,}\nFrom: )/.exec(text);
  if (!at || !text.slice(0, at.index).trim()) return text;
  const below = text.slice(at.index + at[0].length).split("\n");
  if (at[1]!.startsWith("On ") && below.some((l) => l.trim() && !l.startsWith(">"))) return text;
  return text.slice(0, at.index).trim();
}

const CHECKS = "Authentication-Results";
const LINE = ["From", "Subject", "Date", CHECKS];

/**
 * What the engine's guards need to know about an email (sticks-server patch 0010): what Google itself found out about who
 * sent it, and that it lies in Spam. The engine makes a line of the first ("Not verified: ...") and takes the raw words out;
 * an email in Spam it gives only when the owner asked for it. Google's own result is the first one in the email.
 */
function forTheGuards(m: Meta): Record<string, unknown> {
  const found = header(m, CHECKS);
  return { ...(/^\s*mx\.google\.com\s*;/i.test(found) ? { auth_results: found } : {}), ...(m.labelIds?.includes("SPAM") ? { labels: ["SPAM"] } : {}) };
}

/** The largest file a Stick opens; it is not fetched when it is larger. */
export const MOST_FILE_BYTES = 20 * 1024 * 1024;

/** One line of a list of emails: enough to see whether it is worth opening. */
async function line(m: { id: string; threadId?: string }, ctx: Ctx): Promise<Record<string, unknown>> {
  try {
    const got = await metadata(m.id, ctx, LINE);
    return { ...m, from: header(got, "From"), subject: header(got, "Subject"), date: header(got, "Date"), ...(got.labelIds?.includes("UNREAD") ? { unread: true } : {}), ...forTheGuards(got) };
  } catch (error) {
    if (/^Gmail 404/.test(error instanceof Error ? error.message : "")) return { ...m, subject: "(deleted)" };
    throw error;
  }
}

// ---- mail a Stick waits for ----------------------------------------------------------------------------------------
// Not a tool: the engine's own look for the emails its Sticks wait for (sticks-server mail-tracking.ts). It costs no
// model turn. It asks Gmail for the numbers of the emails that came in since the last look, and opens the first lines of
// only those that belong to a conversation or a sender somebody waits for.

/** at: when Gmail got it, in milliseconds. */
export type Incoming = { id: string; threadId: string; from: string; sender: string; subject: string; at: number; auto: boolean; bounced: boolean };
export type WaitingFor = { after: Date; threads: readonly string[]; senders: readonly string[]; subjects: readonly string[] };

/** An answer a machine wrote: out of office, "we got your mail". */
const byMachine = (m: Meta): boolean =>
  /^auto-(replied|generated)/i.test(header(m, "Auto-Submitted")) || !!header(m, "X-Autoreply") || !!header(m, "X-Autorespond") || /^(auto_reply|bulk|junk)$/i.test(header(m, "Precedence").trim());
/** "Your message could not be delivered". */
const isBounce = (from: string): boolean => /^(mailer-daemon|postmaster)@/i.test(address(from));

async function listed(q: string, ctx: Ctx): Promise<Array<{ id: string; threadId: string }>> {
  const out: Array<{ id: string; threadId: string }> = [];
  let page = "";
  for (let i = 0; i < 20; i++) {
    const params = new URLSearchParams({ q, maxResults: "500", ...(page ? { pageToken: page } : {}) });
    const got = (await gmail(`/messages?${params}`, ctx)) as { messages?: Array<{ id: string; threadId: string }>; nextPageToken?: string };
    out.push(...(got.messages ?? []));
    if (!got.nextPageToken) break;
    page = got.nextPageToken;
  }
  return out;
}

export async function incoming(ctx: Ctx, want: WaitingFor): Promise<Incoming[]> {
  const since = `after:${Math.floor(want.after.getTime() / 1000)} -in:sent -in:drafts -in:chats`;
  const hits = new Map<string, { id: string; threadId: string }>();
  const threads = new Set(want.threads);
  if (threads.size) for (const m of await listed(since, ctx)) if (threads.has(m.threadId)) hits.set(m.id, m);
  const terms = [...want.senders.map((s) => `from:${s}`), ...want.subjects.map((s) => `subject:"${s.replace(/"/g, "")}"`)];
  // A few at a time: Gmail takes a search of limited length.
  for (let i = 0; i < terms.length; i += 25) for (const m of await listed(`${since} {${terms.slice(i, i + 25).join(" ")}}`, ctx)) hits.set(m.id, m);
  const got = await inTurns([...hits.values()], async (m) => ({ ...(await metadata(m.id, ctx, ["From", "Subject", "Auto-Submitted", "X-Autoreply", "X-Autorespond", "Precedence"])), threadId: m.threadId }));
  return got
    .filter((m) => !m.labelIds?.some((l) => l === "SENT" || l === "DRAFT"))
    .map((m) => {
      const from = header(m, "From");
      const bounced = isBounce(from);
      return { id: m.id, threadId: m.threadId, from, sender: address(from), subject: header(m, "Subject"), at: Number(m.internalDate ?? 0), auto: !bounced && byMachine(m), bounced };
    });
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

/** The engine takes those emails' text out of what the Stick still carries along; one line stays (sticks-server patch 0104). */
const NOT_NEEDED = {
  type: "array",
  items: { type: "string" },
  description: "Ids of emails you read before and don't need any more. Their text leaves this chat, which saves credits; one line stays.",
};

export const tools = [
  {
    name: "gmail_search",
    description:
      "Search Gmail with Gmail's query syntax (for example from:ray@example.com is:unread). Gives each email's sender, " +
      "subject and date: open only the ones you need with gmail_read.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number", description: "Max messages (1-50, default 10)." },
        not_needed: NOT_NEEDED,
      },
      required: ["query"],
    },
    write: false,
    run: async (input: { query: string; limit?: number; not_needed?: string[] }, ctx: Ctx) => {
      const q = new URLSearchParams({
        q: input.query,
        maxResults: String(Math.min(Math.max(input.limit ?? 10, 1), 50)),
      });
      const got = (await gmail(`/messages?${q}`, ctx)) as { messages?: Array<{ id: string; threadId: string }>; nextPageToken?: string };
      const messages = await inTurns(got.messages ?? [], ({ id, threadId }) => line({ id, threadId }, ctx));
      return { messages, ...(got.nextPageToken ? { more: true } : {}) };
    },
  },
  {
    name: "gmail_read",
    description: "Read one Gmail message by id: who it is from and to, its text and the names of its attachments.",
    input_schema: {
      type: "object",
      properties: {
        message_id: { type: "string" },
        with_quoted: { type: "boolean", description: "Also the earlier emails quoted below a reply. Left out otherwise." },
        start: { type: "number", description: "For a long email: the character to read on from, as the last answer said." },
        not_needed: NOT_NEEDED,
      },
      required: ["message_id"],
    },
    write: false,
    run: async (input: { message_id: string; with_quoted?: boolean; start?: number; not_needed?: string[] }, ctx: Ctx) => {
      const m = (await gmail(`/messages/${encodeURIComponent(input.message_id)}?format=full`, ctx)) as Meta;
      const whole = bodyText(m.payload);
      const text = input.with_quoted ? whole : withoutQuoted(whole);
      const start = Math.max(0, Math.floor(input.start ?? 0));
      const files = [...walk(m.payload)].filter((p) => p.filename).map((p) => ({ name: p.filename, type: p.mimeType, bytes: p.body?.size }));
      const head = Object.fromEntries(["From", "To", "Cc", "Subject", "Date"].map((h) => [h.toLowerCase(), header(m, h)]).filter(([, v]) => v));
      return {
        id: m.id,
        threadId: m.threadId,
        ...forTheGuards(m),
        ...head,
        body: text.slice(start, start + BODY_CHARS),
        ...(text.length > start + BODY_CHARS ? { read_on_from: start + BODY_CHARS } : {}),
        ...(text.length < whole.length ? { quoted_left_out: true } : {}),
        ...(files.length ? { attachments: files } : {}),
      };
    },
  },
  {
    name: "gmail_open_file",
    description:
      "Open a file attached to a Gmail message and read what it says: a PDF, a Word or Excel file, a text file or a " +
      "picture. For a quote, an invoice, a price list. Take the file's name from gmail_read.",
    input_schema: {
      type: "object",
      properties: {
        message_id: { type: "string" },
        filename: { type: "string", description: "The attachment's name, as gmail_read gave it." },
        which_one: { type: "number", description: "Which one, when several attachments have that name (1 is the first)." },
        start: { type: "number", description: "For a long file: the character to read on from, as the last answer said." },
        page: { type: "number", description: "Show this page of a PDF as a picture: for a scan, a drawing or a stamp." },
      },
      required: ["message_id", "filename"],
    },
    write: false,
    run: async (input: { message_id: string; filename: string; which_one?: number; start?: number; page?: number }, ctx: Ctx) => {
      if (!ctx.openFile) throw new Error("Files can't be opened here");
      const id = encodeURIComponent(input.message_id);
      const m = (await gmail(`/messages/${id}?format=full`, ctx)) as Meta;
      // Where hostile mail lands. The Stick may read such an email on its owner's word, never open what came with it.
      if (m.labelIds?.includes("SPAM")) return { opened: false, why: "This email is in Spam: a file that came with it is not opened. The owner can move the email to the inbox first." };
      const files = [...walk(m.payload)].filter((p) => p.filename);
      const same = (a = "", b = "") => a.trim().toLowerCase() === b.trim().toLowerCase();
      const named = files.filter((p) => same(p.filename, input.filename));
      const file = named[Math.max(1, Math.floor(input.which_one ?? 1)) - 1];
      const seen = files.map((p) => p.filename);
      if (!file) return { opened: false, why: files.length ? "This email has no such file." : "This email has no files.", ...(seen.length ? { attachments: seen } : {}) };
      if (named.length > 1 && input.which_one === undefined) return { opened: false, why: `${named.length} files have this name: say which with which_one.`, attachments: seen };
      if ((file.body?.size ?? 0) > MOST_FILE_BYTES) return { file: file.filename, opened: false, why: "It is over 20 MB, which is too large to open here. Ask for a smaller one." };
      const data = file.body?.data ?? (file.body?.attachmentId ? ((await gmail(`/messages/${id}/attachments/${encodeURIComponent(file.body.attachmentId)}`, ctx)) as { data?: string }).data : "");
      return ctx.openFile({ name: file.filename!, data: Buffer.from(data ?? "", "base64url"), start: input.start, page: input.page });
    },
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
