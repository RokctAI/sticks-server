// Sticks side for Google Drive. Uses the shared connection stored by Pulsar.
type Ctx = { connection: Record<string, unknown> };

const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";

function token(ctx: Ctx): string {
  const t = String(ctx.connection.access_token ?? "");
  if (!t) throw new Error("Google Drive is not connected");
  return t;
}

async function drive(path: string, ctx: Ctx, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${DRIVE}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token(ctx)}`, ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`Drive ${res.status}: ${await res.text()}`);
  return res;
}

export const tools = [
  {
    name: "gdrive_search_files",
    description: "Search Drive files by name.",
    input_schema: {
      type: "object",
      properties: {
        name_contains: { type: "string" },
        limit: { type: "number" },
      },
      required: ["name_contains"],
    },
    write: false,
    run: async (input: { name_contains: string; limit?: number }, ctx: Ctx) => {
      const safe = input.name_contains.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
      const size = Math.min(Math.max(input.limit ?? 20, 1), 100);
      const q = new URLSearchParams({
        q: `name contains '${safe}' and trashed = false`,
        fields: "files(id,name,mimeType,modifiedTime,parents)",
        pageSize: String(size),
      });
      return (await drive(`/files?${q}`, ctx)).json();
    },
  },
  {
    name: "gdrive_read_file",
    description: "Read a Drive file as text. Google Docs and Slides are exported as plain text; Sheets as CSV.",
    input_schema: {
      type: "object",
      properties: { file_id: { type: "string" } },
      required: ["file_id"],
    },
    write: false,
    run: async (input: { file_id: string }, ctx: Ctx) => {
      const id = encodeURIComponent(input.file_id);
      const meta = (await (await drive(`/files/${id}?fields=mimeType,name`, ctx)).json()) as {
        mimeType: string;
        name: string;
      };
      const isGoogle = meta.mimeType.startsWith("application/vnd.google-apps.");
      const path = isGoogle
        ? `/files/${id}/export?mimeType=${meta.mimeType.includes("spreadsheet") ? "text/csv" : "text/plain"}`
        : `/files/${id}?alt=media`;
      return { name: meta.name, text: await (await drive(path, ctx)).text() };
    },
  },
  {
    name: "gdrive_create_folder",
    description: "Create a folder, optionally inside a parent folder. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string" },
        parent_id: { type: "string", description: "Optional parent folder id." },
      },
      required: ["name"],
    },
    write: true,
    run: async (input: { name: string; parent_id?: string }, ctx: Ctx) => {
      const body = {
        name: input.name,
        mimeType: "application/vnd.google-apps.folder",
        ...(input.parent_id ? { parents: [input.parent_id] } : {}),
      };
      return (
        await drive("/files?fields=id,name,mimeType", ctx, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json();
    },
  },
  {
    name: "gdrive_create_text_file",
    description: "Create a plain-text file, optionally inside a folder. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string" },
        content: { type: "string" },
        parent_id: { type: "string", description: "Optional parent folder id." },
      },
      required: ["name", "content"],
    },
    write: true,
    run: async (input: { name: string; content: string; parent_id?: string }, ctx: Ctx) => {
      const boundary = "rokct-boundary-" + Math.random().toString(36).slice(2);
      const metadata = { name: input.name, ...(input.parent_id ? { parents: [input.parent_id] } : {}) };
      const multipart =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${input.content}\r\n--${boundary}--`;
      const res = await fetch(`${UPLOAD}/files?uploadType=multipart&fields=id,name,mimeType`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token(ctx)}`,
          "Content-Type": `multipart/related; boundary=${boundary}`,
        },
        body: multipart,
      });
      if (!res.ok) throw new Error(`Drive ${res.status}: ${await res.text()}`);
      return res.json();
    },
  },
];
