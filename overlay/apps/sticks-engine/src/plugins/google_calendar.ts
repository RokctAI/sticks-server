// Sticks side for Google Calendar. Uses the shared connection stored by Pulsar.
type Ctx = { connection: Record<string, unknown> };

const CAL = "https://www.googleapis.com/calendar/v3";

function token(ctx: Ctx): string {
  const t = String(ctx.connection.access_token ?? "");
  if (!t) throw new Error("Google Calendar is not connected");
  return t;
}

async function cal(path: string, ctx: Ctx, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(`${CAL}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token(ctx)}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`Calendar ${res.status}: ${await res.text()}`);
  return res.json();
}

export const tools = [
  {
    name: "calendar_list_events",
    description: "List events on the primary calendar between two ISO datetimes.",
    input_schema: {
      type: "object",
      properties: {
        start: { type: "string", description: "ISO 8601 start." },
        end: { type: "string", description: "ISO 8601 end." },
        limit: { type: "number", description: "Max events (1-100)." },
      },
      required: ["start", "end"],
    },
    write: false,
    run: async (input: { start: string; end: string; limit?: number }, ctx: Ctx) => {
      const q = new URLSearchParams({
        timeMin: input.start,
        timeMax: input.end,
        singleEvents: "true",
        orderBy: "startTime",
        maxResults: String(Math.min(Math.max(input.limit ?? 20, 1), 100)),
      });
      return cal(`/calendars/primary/events?${q}`, ctx);
    },
  },
  {
    name: "calendar_free_busy",
    description: "Return busy periods on the primary calendar between two ISO datetimes.",
    input_schema: {
      type: "object",
      properties: {
        start: { type: "string", description: "ISO 8601 start." },
        end: { type: "string", description: "ISO 8601 end." },
      },
      required: ["start", "end"],
    },
    write: false,
    run: async (input: { start: string; end: string }, ctx: Ctx) =>
      cal("/freeBusy", ctx, {
        method: "POST",
        body: JSON.stringify({ timeMin: input.start, timeMax: input.end, items: [{ id: "primary" }] }),
      }),
  },
  {
    name: "calendar_create_event",
    description: "Create an event on the primary calendar. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        start: { type: "string", description: "ISO 8601 start with offset." },
        end: { type: "string", description: "ISO 8601 end with offset." },
        attendees: { type: "array", items: { type: "string" }, description: "Attendee email addresses." },
        description: { type: "string" },
      },
      required: ["summary", "start", "end"],
    },
    write: true,
    run: async (
      input: { summary: string; start: string; end: string; attendees?: string[]; description?: string },
      ctx: Ctx,
    ) =>
      cal("/calendars/primary/events", ctx, {
        method: "POST",
        body: JSON.stringify({
          summary: input.summary,
          description: input.description,
          start: { dateTime: input.start },
          end: { dateTime: input.end },
          attendees: (input.attendees ?? []).map((email) => ({ email })),
        }),
      }),
  },
];
