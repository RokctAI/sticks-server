// Pulsar plugins (Ray 11-21: every part of Pulsar reachable from Rakazo, one plugin per area). Each area becomes
// one plugin with five general tools (find, get, create, update, submit) over that area's record types. They come with
// Pulsar itself, so they are on for every business whose plan has them (stick-tools.ts, Ray 2026-12-15). Reads run
// freely; create, update and submit ask the owner each time (upstream's approval for write calls). The engine proxy only
// touches the area's own record types, and calls Pulsar's /api/resource with the Stick's own token, so Pulsar's role
// permissions for that Stick apply.
import { isPicture } from "./open-file.js";
import { PulsarProxyError } from "./pulsar-plugin-docs.js";

export * from "./pulsar-plugin-docs.js";

/** The largest document Pulsar reads (core pulsar/parsers_api.py MAX_BYTES). */
export const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;

/**
 * What a Stick asks to have read (documents_parse), with the file itself in place of its path. A Stick only knows where
 * the file is on its own computer; `read` fetches it there and no further. What it is goes by what it holds, not by its
 * name or by what the Stick says.
 */
export async function withDocument(body: Record<string, unknown>, read: (path: string) => Promise<Uint8Array>): Promise<Record<string, unknown>> {
  const { type, file, text } = body;
  if (typeof file !== "string" || !file.trim()) {
    if (typeof text === "string" && text.trim()) return { type, text };
    throw new PulsarProxyError("Say which file to read: its path on your computer, as the chat gave it. Nothing was read.", 400);
  }
  const path = file.trim();
  if (path.split(/[\\/]/).includes("..")) throw new PulsarProxyError("That is not a file on your computer. Nothing was read.", 400);
  let data: Uint8Array;
  try {
    data = await read(path);
  } catch {
    throw new PulsarProxyError(`There is no file ${path} on your computer. Nothing was read.`, 400);
  }
  if (data.byteLength > MAX_DOCUMENT_BYTES) throw new PulsarProxyError("The file is over 15 MB. Ask the person for a smaller one. Nothing was read.", 400);
  const kind = isPicture(data) ? "image" : Buffer.from(data.subarray(0, 1024)).includes("%PDF-") ? "pdf" : undefined;
  if (!kind) throw new PulsarProxyError("Only a PDF or a photo (JPG or PNG) can be read this way. Open any other file with your file tools. Nothing was read.", 400);
  return { type, file_base64: Buffer.from(data).toString("base64"), kind };
}

/** Of one answer, written as JSON. The engine cuts a tool's answer at 12,000 characters, in the middle of it. */
const ANSWER_CHARS = 10_000;
/** What Pulsar's own record says that the fields and rows don't: whether it adds up, and whether the file was changed. */
const CHECKS = ["needs_review", "checks_failed", "authenticity", "period", "mismatches", "balance_checked"];

/**
 * What the Stick gets of a document that was read: the fields, and as many rows as fit in one answer, from `startRow` on.
 * A bank statement of one month is longer than that, and Pulsar sends its rows twice (`rows`, and in `record`).
 */
export function documentAnswer(answer: unknown, startRow: unknown): unknown {
  const a = answer as { result?: unknown; rows?: unknown; record?: unknown } | null;
  if (!a || typeof a !== "object") return answer;
  if (a.result && typeof a.result === "object") return { ...a, result: documentAnswer(a.result, startRow) };
  if (!Array.isArray(a.rows)) return answer;
  const { rows, record, ...rest } = a as { rows: unknown[]; record?: Record<string, unknown> };
  const said = { ...((record?.parsed as object | undefined) ?? {}), ...record } as Record<string, unknown>;
  const checks = Object.fromEntries(CHECKS.filter((k) => said[k] !== undefined && said[k] !== null).map((k) => [k, said[k]]));
  const from = Math.min(Math.max(0, Math.floor(Number(startRow) || 0)), rows.length);
  let room = ANSWER_CHARS - JSON.stringify({ ...rest, ...checks }).length;
  let end = from;
  while (end < rows.length && (room -= JSON.stringify(rows[end]).length + 1) >= 0) end++;
  if (end === from && from < rows.length) end++; // one row at least, so reading on always gets further
  return {
    ...rest,
    ...checks,
    rows: rows.slice(from, end),
    rows_in_all: rows.length,
    ...(end < rows.length ? { read_on_from_row: end } : {}),
  };
}
