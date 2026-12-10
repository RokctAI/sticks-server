// Sticks side for Microsoft 365. The engine imports this at build time.
// Uses the shared connection stored by Pulsar; never a separate sign-in.
type Ctx = { connection: Record<string, unknown> };

const GRAPH = "https://graph.microsoft.com/v1.0";

async function graph(path: string, ctx: Ctx, init: RequestInit = {}): Promise<unknown> {
  const token = String(ctx.connection.access_token ?? "");
  if (!token) throw new Error("Microsoft 365 is not connected");
  const res = await fetch(`${GRAPH}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`Graph ${res.status}: ${await res.text()}`);
  return res.status === 202 || res.status === 204 ? {} : res.json();
}

export const tools = [
  {
    name: "m365_list_mail",
    description: "List recent Outlook messages.",
    input_schema: {
      type: "object",
      properties: { top: { type: "number", description: "How many messages (max 50)." } },
    },
    write: false,
    run: async (input: { top?: number }, ctx: Ctx) => {
      const top = Math.min(Math.max(input.top ?? 10, 1), 50);
      return graph(`/me/messages?$top=${top}&$select=id,subject,from,receivedDateTime,isRead`, ctx);
    },
  },
  {
    name: "m365_list_events",
    description: "List calendar events between two ISO datetimes.",
    input_schema: {
      type: "object",
      properties: {
        start: { type: "string", description: "ISO 8601 start." },
        end: { type: "string", description: "ISO 8601 end." },
      },
      required: ["start", "end"],
    },
    write: false,
    run: async (input: { start: string; end: string }, ctx: Ctx) => {
      const q = new URLSearchParams({ startDateTime: input.start, endDateTime: input.end });
      return graph(`/me/calendarView?${q}`, ctx);
    },
  },
  {
    name: "m365_send_mail",
    description: "Send an email from the connected Outlook account. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient email address." },
        subject: { type: "string" },
        body: { type: "string", description: "Plain-text body." },
      },
      required: ["to", "subject", "body"],
    },
    write: true,
    run: async (input: { to: string; subject: string; body: string }, ctx: Ctx) => {
      await graph("/me/sendMail", ctx, {
        method: "POST",
        body: JSON.stringify({
          message: {
            subject: input.subject,
            body: { contentType: "Text", content: input.body },
            toRecipients: [{ emailAddress: { address: input.to } }],
          },
        }),
      });
      return { sent: true };
    },
  },
  {
    name: "m365_create_event",
    description: "Create a calendar event. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        subject: { type: "string" },
        start: { type: "string", description: "ISO 8601 start, UTC or with offset." },
        end: { type: "string", description: "ISO 8601 end, UTC or with offset." },
        attendees: { type: "array", items: { type: "string" }, description: "Attendee email addresses." },
        body: { type: "string", description: "Plain-text description." },
      },
      required: ["subject", "start", "end"],
    },
    write: true,
    run: async (
      input: { subject: string; start: string; end: string; attendees?: string[]; body?: string },
      ctx: Ctx,
    ) => {
      const event = {
        subject: input.subject,
        start: { dateTime: input.start, timeZone: "UTC" },
        end: { dateTime: input.end, timeZone: "UTC" },
        body: { contentType: "Text", content: input.body ?? "" },
        attendees: (input.attendees ?? []).map((address) => ({
          emailAddress: { address },
          type: "required",
        })),
      };
      return graph("/me/events", ctx, { method: "POST", body: JSON.stringify(event) });
    },
  },
];
