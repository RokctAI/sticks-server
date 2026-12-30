// Sticks side for Google Drive. Uses the shared connection stored by Pulsar.
type Ctx = {
  connection: Record<string, unknown>;
  /** The engine opens a PDF, a Word or Excel file or a picture (Sticks open-file.ts). Its bytes never go to the Stick. */
  openFile?: (file: { name: string; data: Uint8Array; start?: unknown; page?: unknown; from?: "web" }) => Promise<unknown>;
};

const MOST_FILE_BYTES = 20 * 1024 * 1024;
/** Of one answer: a longer one is cut off before the Stick sees it. */
const PIECE = 9_000;
/** PDF, the new and the old kind of Word and Excel, PNG, JPEG, GIF, WebP: by the first bytes, never by the name. */
const NOT_TEXT = /^(%PDF-|PK\x03\x04|\xd0\xcf\x11\xe0|\x89PNG|\xff\xd8\xff|GIF8|RIFF[\s\S]{4}WEBP)/;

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
    description:
      "Read a Drive file: a Google Doc, Sheet or Slides, a PDF, a Word or Excel file, a text file or a picture. " +
      "Google Docs and Slides come as plain text; Sheets as CSV.",
    input_schema: {
      type: "object",
      properties: {
        file_id: { type: "string" },
        start: { type: "number", description: "For a long file: the character to read on from, as the last answer said." },
        page: { type: "number", description: "Show this page of a PDF as a picture: for a scan, a drawing or a stamp." },
      },
      required: ["file_id"],
    },
    write: false,
    run: async (input: { file_id: string; start?: number; page?: number }, ctx: Ctx) => {
      const id = encodeURIComponent(input.file_id);
      const meta = (await (await drive(`/files/${id}?fields=mimeType,name,size`, ctx)).json()) as {
        mimeType: string;
        name: string;
        size?: string;
      };
      if (Number(meta.size ?? 0) > MOST_FILE_BYTES) return { name: meta.name, opened: false, why: "It is over 20 MB, which is too large to open here." };
      const isGoogle = meta.mimeType.startsWith("application/vnd.google-apps.");
      const path = isGoogle
        ? `/files/${id}/export?mimeType=${meta.mimeType.includes("spreadsheet") ? "text/csv" : "text/plain"}`
        : `/files/${id}?alt=media`;
      const data = new Uint8Array(await (await drive(path, ctx)).arrayBuffer());
      if (NOT_TEXT.test(Buffer.from(data.subarray(0, 16)).toString("latin1"))) {
        if (!ctx.openFile) return { name: meta.name, opened: false, why: "Files of this kind can't be opened here." };
        return ctx.openFile({ name: meta.name, data, start: input.start, page: input.page, from: "web" });
      }
      if (data.subarray(0, 8000).includes(0)) return { name: meta.name, opened: false, why: "It is not a text, a PDF, a Word or Excel file or a picture, so there is nothing to read in it." };
      const text = new TextDecoder().decode(data);
      const from = Math.min(Math.max(0, Math.floor(input.start ?? 0)), text.length);
      const part = text.slice(from, from + PIECE);
      return { name: meta.name, text: part, ...(from + part.length < text.length ? { read_on_from: from + part.length } : {}) };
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
