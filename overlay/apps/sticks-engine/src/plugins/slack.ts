// Sticks side for Slack. Uses the bot token stored on the shared connection.
type Ctx = { connection: Record<string, unknown> };

const API = "https://slack.com/api";

async function slack(method: string, ctx: Ctx, params: Record<string, string> = {}, body?: unknown): Promise<unknown> {
  const token = String(ctx.connection.bot_token ?? "");
  if (!token) throw new Error("Slack is not connected");
  const url = `${API}/${method}?${new URLSearchParams(params)}`;
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json; charset=utf-8" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as { ok: boolean; error?: string };
  if (!json.ok) throw new Error(`Slack ${method}: ${json.error ?? res.status}`);
  return json;
}

function limit(n: number | undefined): string {
  return String(Math.min(Math.max(n ?? 20, 1), 100));
}

export const tools = [
  {
    name: "slack_list_channels",
    description: "List public channels in the workspace.",
    input_schema: { type: "object", properties: { limit: { type: "number" } } },
    write: false,
    run: async (input: { limit?: number }, ctx: Ctx) =>
      slack("conversations.list", ctx, { limit: limit(input.limit), types: "public_channel" }),
  },
  {
    name: "slack_read_channel",
    description: "Read recent messages in a channel.",
    input_schema: {
      type: "object",
      properties: {
        channel_id: { type: "string" },
        limit: { type: "number" },
      },
      required: ["channel_id"],
    },
    write: false,
    run: async (input: { channel_id: string; limit?: number }, ctx: Ctx) =>
      slack("conversations.history", ctx, { channel: input.channel_id, limit: limit(input.limit) }),
  },
  {
    name: "slack_post_message",
    description: "Post a message to a channel as the bot. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        channel_id: { type: "string" },
        text: { type: "string" },
      },
      required: ["channel_id", "text"],
    },
    write: true,
    run: async (input: { channel_id: string; text: string }, ctx: Ctx) =>
      slack("chat.postMessage", ctx, {}, { channel: input.channel_id, text: input.text }),
  },
  {
    name: "slack_reply_thread",
    description: "Reply in an existing message thread as the bot. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        channel_id: { type: "string" },
        thread_ts: { type: "string", description: "Timestamp of the parent message." },
        text: { type: "string" },
      },
      required: ["channel_id", "thread_ts", "text"],
    },
    write: true,
    run: async (input: { channel_id: string; thread_ts: string; text: string }, ctx: Ctx) =>
      slack("chat.postMessage", ctx, {}, { channel: input.channel_id, thread_ts: input.thread_ts, text: input.text }),
  },
  {
    name: "slack_list_users",
    description: "List users in the workspace.",
    input_schema: { type: "object", properties: { limit: { type: "number" } } },
    write: false,
    run: async (input: { limit?: number }, ctx: Ctx) => slack("users.list", ctx, { limit: limit(input.limit) }),
  },
];
