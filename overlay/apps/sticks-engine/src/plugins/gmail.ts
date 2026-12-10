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
];
